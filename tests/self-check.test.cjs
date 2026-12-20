const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../index.js'), 'utf8').replace(/^import[^;]+;\r?\n/gm, '');
let adapters;
before(async () => { adapters = await import('../api-providers.mjs'); });

function harness() {
    const timers = new Map();
    let timerId = 0;
    const settings = { enabled: true, mode: 'dual_api', injection: {}, presets: [], dualApi: {
        endpoint: 'https://example.test/v1', apiKey: 'private-test-key', models: ['first', 'second', 'third'],
        fallbacks: [], perModelAttempts: 2, timeoutSeconds: 120, maxTokens: 4096, retryTransient: true, contextMode: 'recent5',
    } };
    const context = { chat: [{ is_user: true, mes: 'request' }], chatId: 'chat-a', callGenericPopup: async () => 1, POPUP_TYPE: {CONFIRM: 1}, POPUP_RESULT: {AFFIRMATIVE: 1, NEGATIVE: 0}, extensionSettings: { sillytavern_self_check: settings }, setExtensionPrompt() {} };
    const scope = vm.createContext({
        ...adapters,
        console: { warn() {}, error() {}, info() {} }, structuredClone, AbortController, URL, Blob,
        jQuery() {}, $: () => ({ text() {}, html() {} }), toastr: { warning() {}, success() {}, error() {} },
        SillyTavern: { getContext: () => context },
        setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
        clearTimeout(id) { timers.delete(id); }, settings,
    });
    vm.runInContext(source, scope);
    vm.runInContext(`const realGetActiveQuestions = getActiveQuestions; const realGetActiveReferences = getActiveReferences; const realGetDualApiQuestions = getDualApiQuestions; const realSaveDiagnostic = saveDiagnostic; const realNormalizeSettings = normalizeSettings; normalizeSettings = () => settings;
        saveDiagnostic = async () => {}; addRuntimeLog = () => {}; renderAll = () => {};
        getDualApiCharacterContext = () => 'card'; getReviewSource = () => null;
        selectedRepairDirectives = () => []; getCurrentEntity = () => ({ name: 'test', key: 'test' });
        getActiveQuestions = () => questions; getDualApiQuestions = () => questions;
        getActiveReferences = () => []; getSelectedTemporaryInstructions = () => [];
        const questions = [{id:'stable-a',text:'first question'}, {id:'stable-b',text:'second question',requireEvidence:true}];
    `, scope);
    const run = code => vm.runInContext(code, scope);
    const response = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => typeof body === 'string' ? body : JSON.stringify(body) });
    const good = '<stsc_self_check><item id="q1"><answer>A</answer></item><item id="q2"><answer>B</answer><evidence>E</evidence></item></stsc_self_check>';
    let calls = [];
    const mock = fn => { scope.fetch = async (url, init) => { calls.push(JSON.parse(init.body)); return fn(calls.length, init); }; };
    const call = options => run(`callDualApiSelfCheck({chat:[], questions, references:[],temporaryInstructions:[],settings}, ${JSON.stringify(options || {})})`);
    return { scope, run, response, good, mock, call, calls, settings, context, timers };
}

test('valid response stops after first candidate, including provider warning', async () => {
    for (const status of [200, 500]) {
        const h = harness();
        h.mock(() => h.response(status, { choices: [{ message: { content: h.good } }], ...(status === 500 ? { error: 'warning' } : {}) }));
        const result = await h.call();
        assert.equal(h.calls.length, 1);
        assert.equal(result.text, h.good);
    }
});

test('explicit failures try each of the first two models twice', async () => {
    const h = harness(); h.mock(() => h.response(429, { error: { message: 'rate limit' } }));
    await assert.rejects(h.call());
    assert.deepEqual(h.calls.map(c => c.model), ['first', 'first', 'second', 'second']);
});

test('second candidate can succeed after explicit failure', async () => {
    const h = harness(); h.mock(n => h.response(n === 1 ? 401 : 200, n === 1 ? { error: 'invalid key' } : { text: h.good }));
    assert.equal((await h.call()).model, 'first'); assert.equal(h.calls.length, 2);
});

test('timeout waits configured 120 seconds, aborts once and never switches', async () => {
    const h = harness();
    h.mock((n, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))));
    const pending = h.call();
    const timer = [...h.timers.values()][0]; assert.equal(timer.ms, 120000); timer.fn();
    await assert.rejects(pending, error => error.code === 'timeout'); assert.equal(h.calls.length, 1);
});

test('network interruption and gateway timeout do not launch another paid request', async () => {
    for (const status of [0, 408, 504]) {
        const h = harness(); h.mock(() => { if (!status) throw new TypeError('network'); return h.response(status, { error: 'timeout' }); });
        await assert.rejects(h.call()); assert.equal(h.calls.length, 1);
    }
});

test('test and disabled fallback each limit to a single request', async () => {
    for (const testOnly of [true, false]) {
        const h = harness(); h.settings.dualApi.retryTransient = testOnly;
        h.mock(() => h.response(500, { error: 'failure' }));
        await assert.rejects(h.call(testOnly ? { candidateLimit: 1 } : {})); assert.equal(h.calls.length, 1);
    }
});

test('incomplete answers exhaust model retries before main supplement', async () => {
    const h = harness(); h.mock(() => h.response(200, { text: '<stsc_self_check><item id="q2"><answer>B</answer></item></stsc_self_check>' }));
    await h.run("sillyTavernSelfCheckInterceptor([], 0, () => {}, 'normal')");
    assert.equal(h.calls.length, 4);
    assert.equal(h.run('pendingRun.supplementQuestions.length'), 2);
    assert.equal(h.run('pendingRun.dualParsed.answers[0].answer'), '');
    assert.equal(h.run('pendingRun.dualParsed.answers[1].answer'), 'B');
    assert.equal(h.run("runtimePromptTexts.has('stsc_supplement')"), true);
});

test('two failures fall back to main API when takeover is selected', async () => {
    const h = harness(); h.settings.dualApi.failureMode = 'fallback_single'; h.mock(() => h.response(500, { error: 'unavailable' }));
    await h.run("sillyTavernSelfCheckInterceptor([], 0, () => { throw Error('unexpected stop'); }, 'normal')");
    assert.equal(h.calls.length, 4); assert.equal(h.run('pendingRun.mode'), 'single');
    assert.equal(h.run("runtimePromptTexts.has('stsc_main')"), true);
});

test('manual stop cancels in-flight request and never falls back to main', async () => {
    const h = harness(); let aborted = false; h.scope.abortGeneration = () => { aborted = true; };
    h.mock((n, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))));
    const pending = h.run("sillyTavernSelfCheckInterceptor([], 0, abortGeneration, 'normal')");
    h.run('onGenerationStopped()'); await pending;
    assert.equal(h.calls.length, 1); assert.equal(aborted, true); assert.equal(h.run('pendingRun'), null);
    assert.equal(h.run('dualApiBusy'), false); assert.equal(h.run('runtimePromptTexts.size'), 0);
});

test('supplement merge preserves known answer, adds evidence and does not hide omissions', () => {
    const h = harness();
    h.run(`const initial = parseModelOutput('<stsc_self_check><item id="q2"><answer>keep B</answer></item></stsc_self_check>', questions);
        const missing = dualParsedMissingRequirements(initial, questions);
        const extra = parseModelOutput('<stsc_self_check><item id="q1"><answer>new A</answer></item><item id="q2"><answer>replace B</answer><evidence>new E</evidence></item></stsc_self_check>', missing);
        const merged = mergeSupplementAnswers(initial, extra, questions, missing);`);
    assert.equal(h.run('merged.answers[1].answer'), 'keep B'); assert.equal(h.run('merged.answers[1].evidence'), 'new E');
    assert.equal(h.run('dualParsedIsComplete(merged, questions)'), true);
    assert.equal(h.run("dualParsedIsComplete(mergeSupplementAnswers(initial, {answers:[]}, questions, missing), questions)"), false);
});

test('snapshot removes owned blocks precisely, preserves suffix, roles and multimodal parts', () => {
    const h = harness();
    h.run(`const messages = [{role:'system',content:'prefix<!-- STSC_INJECTION_START:stsc_main -->old<!-- STSC_INJECTION_END:stsc_main -->suffix'}, {role:'user',content:[{type:'text',text:'question'}, {type:'image_url', image_url:{url:'data:image/png;base64,abc'}}]}];
        const cleaned = cleanSnapshotMessages(messages);`);
    assert.equal(h.run('cleaned.messages[0].content'), 'prefixsuffix');
    assert.equal(h.run('cleaned.removedInjections'), 1);
    assert.equal(h.run('cleaned.messages[1].content[1].image_url.url'), 'data:image/png;base64,abc');
    assert.equal(h.run('messages[0].content.includes("old")'), true);
});

test('replay bypasses history truncation and does not append current chat output', async () => {
    const h = harness(); h.context.chat.push({ is_user: false, mes: 'NEW ANSWER MUST NOT LEAK' });
    h.run("latestSnapshot = {chatId:'chat-a',timestamp:1,removedInjections:1,messages:[{role:'user',content:'ORIGINAL PROMPT'}]}");
    h.mock(() => h.response(200, { text: h.good }));
    await h.run('testDualApiSelfCheckOnly()');
    assert.equal(h.calls.length, 1);
    const request = JSON.stringify(h.calls[0]); assert.ok(request.includes('ORIGINAL PROMPT')); assert.ok(!request.includes('NEW ANSWER MUST NOT LEAK'));
});

test('test never substitutes chat history when snapshot is absent or belongs to another chat', async () => {
    for (const snapshot of [null, { chatId: 'other', messages: [] }]) {
        const h = harness(); h.scope.otherSnapshot = snapshot;
        h.run('latestSnapshot = otherSnapshot; readDiagnostic = async () => null;');
        h.mock(() => { throw new Error('must not call'); }); await h.run('testDualApiSelfCheckOnly()'); assert.equal(h.calls.length, 0);
    }
});

test('diagnostics capture request and raw response, omit credentials and preserve long output', async () => {
    const h = harness(); h.run("beginDetailedRun('test')");
    h.mock(() => h.response(200, { text: 'x'.repeat(20000) + 'private-test-key' })); await h.call();
    const detail = h.run('JSON.stringify(detailedRun)'); assert.ok(!detail.includes('private-test-key')); assert.ok(!detail.includes('proxy_password')); assert.ok(detail.includes('x'.repeat(20000)));
    assert.equal(h.run('detailedRun.attempts.length'), 4); assert.equal(h.run('detailedRun.attempts[0].httpStatus'), 200);
});

test('quiet calls cannot overwrite the latest real snapshot', async () => {
    const h = harness(); h.run("latestSnapshot = {chatId:'chat-a',messages:[{role:'user',content:'keep'}]}");
    await h.run("captureRealRequest({type:'quiet',messages:[{role:'user',content:'discard'}]})");
    assert.equal(h.run('latestSnapshot.messages[0].content'), 'keep');
});

test('main response merges local supplement ids, strips the check block and retains the body', async () => {
    const h = harness();
    h.run(`getBoundPreset = () => null; refreshMessageDom = () => {}; updateMessageText = (m, body) => { m.mes = body; };
        saveLatestResult = async result => { globalThis.savedResult = result; }; addGenerationResultLog = () => {};
        questions.push({id:'stable-c',text:'third question'});`);
    h.mock(() => h.response(200, { text: '<stsc_self_check><item id="q1"><answer>A</answer></item><item id="q3"><answer>C</answer></item></stsc_self_check>' }));
    await h.run("sillyTavernSelfCheckInterceptor([], 0, () => {}, 'normal')");
    h.context.chat.push({ is_user: false, mes: '<stsc_self_check><item id="q1"><answer>B</answer><evidence>E</evidence></item></stsc_self_check>ACTUAL BODY' });
    await h.run('handleMessageReceived(1)');
    assert.equal(h.context.chat[1].mes, 'ACTUAL BODY');
    assert.equal(h.run('savedResult.answers[1].answer'), 'B');
    assert.equal(h.run('savedResult.answers[2].answer'), 'C');
    assert.equal(h.run('savedResult.formatIssues.length'), 0);
    assert.equal(h.calls.length, 4);
});

test('IndexedDB keeps bounded run history and latest alias across in-memory resets', async () => {
    const h = harness(); const data = new Map();
    h.scope.indexedDB = { open() {
        const request = {};
        request.result = { createObjectStore() {}, transaction() {
            const tx = { objectStore: () => ({
                put(value, key) { data.set(key, structuredClone(value)); queueMicrotask(() => tx.oncomplete()); },
                delete(key) { data.delete(key); },
                get(key) { const read = {}; queueMicrotask(() => { read.result = structuredClone(data.get(key)); read.onsuccess(); }); return read; },
            }) }; return tx;
        } };
        queueMicrotask(() => { request.onupgradeneeded(); request.onsuccess(); }); return request;
    } };
    h.run("saveDiagnostic = realSaveDiagnostic; beginDetailedRun('test'); updateDetailedRun({status:'completed'}); beginDetailedRun('generation');");
    await h.run('diagnosticWriteQueue');
    h.run('detailedRun = null');
    const saved = await h.run("readDiagnostic('run')");
    assert.equal(data.size, 4); assert.equal(saved.kind, 'generation'); assert.equal(saved.attempts.length, 0);
    assert.equal(data.get('run-index').length,2);
    for (let i=0;i<15;i++) await h.run(`saveDiagnostic('run', {id:'run-'+${i},startedAt:${i}+10000000000000,attempts:[]})`);
    assert.equal(data.get('run-index').length,10);
    assert.equal([...data.keys()].filter(key=>key.startsWith('run:')).length,10);
    assert.equal(data.has('run:run-0'),false);
    assert.equal((await h.run("loadRunDetail('run-14')")).id,'run-14');
    h.settings.runtimeRecordLimit=3;
    await h.run("saveDiagnostic('prune',null)");
    assert.equal(data.get('run-index').length,3);
    assert.equal([...data.keys()].filter(key=>key.startsWith('run:')).length,3);
    assert.equal(data.has('prune'),false);
});

test('slow diagnostic storage never blocks capture before main request', async () => {
    const h = harness();
    h.run('saveDiagnostic = () => new Promise(() => {});');
    assert.equal(h.run("captureRealRequest({type:'normal',messages:[{role:'user',content:'real'}]})"), undefined);
    assert.equal(h.run('latestSnapshot.messages[0].content'), 'real');
});

test('hidden last assistant reply retains preceding user input in every context mode', async () => {
    for (const contextMode of ['recent5', 'custom', 'all']) {
        const h = harness();
        h.settings.dualApi.contextMode = contextMode;
        h.settings.dualApi.customTurns = 1;
        h.context.chat = [
            { is_user: true, is_system: false, mes: 'FLOOR100_VISIBLE_USER_INPUT' },
            { is_user: false, is_system: true, mes: 'FLOOR101_HIDDEN_ANSWER' },
        ];
        // SillyTavern removes hidden messages before calling extension interceptors.
        h.scope.outgoingChat = h.context.chat.filter(message => !message.is_system);
        // A normal generation must not read or require the composer.
        h.scope.document = { querySelector() { throw Error('Unexpected composer read'); } };
        h.mock(() => h.response(200, { text: h.good }));
        await h.run("sillyTavernSelfCheckInterceptor(outgoingChat, 0, () => { throw Error('Unexpected abort'); }, 'normal')");
        assert.equal(h.calls.length, 1);
        const userMessages = h.calls[0].messages.filter(message => message.role === 'user');
        assert.ok(userMessages.some(message => message.content === 'FLOOR100_VISIBLE_USER_INPUT'));
        assert.ok(!JSON.stringify(h.calls[0]).includes('FLOOR101_HIDDEN_ANSWER'));
        assert.equal(h.run('pendingRun.targetMessageFloor'), 2);
    }
});

test('direct generation without a new user message preserves the latest user turn', async () => {
    const h = harness();
    h.context.chat = [
        { is_user: true, is_system: false, mes: 'LAST_USER_INPUT' },
        { is_user: false, is_system: false, mes: 'VISIBLE_ANSWER' },
    ];
    h.scope.outgoingChat = h.context.chat;
    h.scope.document = { querySelector() { throw Error('Unexpected composer read'); } };
    h.mock(() => h.response(200, { text: h.good }));
    await h.run("sillyTavernSelfCheckInterceptor(outgoingChat, 0, () => {}, 'normal')");
    assert.ok(h.calls[0].messages.some(message => message.role === 'user' && message.content === 'LAST_USER_INPUT'));
});

test('mixed-provider fallback uses second channel after two attempts on first channel', async () => {
    const h = harness(); h.settings.dualApi.models = ['first'];
    h.settings.dualApi.fallbacks = [{ id:'native',provider:'claude',endpoint:'https://api.anthropic.com/v1',apiKey:'native-secret',models:['claude-sonnet-4-6'] }];
    h.mock(n => n <= 2 ? h.response(401, {error:'invalid key'}) : h.response(200,{content:[{type:'text',text:h.good}]}));
    const result = await h.call();
    assert.equal(h.calls.length,3); assert.equal(h.calls[2].chat_completion_source,'claude');
    assert.equal(h.calls[2].use_sysprompt,true); assert.equal(h.calls[2].proxy_password,'native-secret');
    assert.equal(result.text,h.good);
});

test('channel provider switch clears all selected models and secrets only on that channel', () => {
    const h = harness(); h.settings.dualApi.fallbacks = [{id:'native',provider:'custom',apiKey:'old-secret',model:'old',models:['old','old2']}];
    h.run("changeChannelProvider = changeChannelProvider; resetDualApiModelState = () => {};");
    h.run("changeChannelProvider(settings.dualApi.fallbacks[0], 'gemini')");
    assert.equal(h.settings.dualApi.apiKey,'private-test-key');
    assert.equal(h.settings.dualApi.fallbacks[0].apiKey,'');
    assert.equal(h.settings.dualApi.fallbacks[0].models.length,0);
    assert.equal(h.settings.dualApi.fallbacks[0].endpoint,adapters.API_PROVIDERS.gemini.endpoint);
});

test('connection test sends only the isolated probe, does not replace generation diagnostics', async () => {
    const h = harness(); h.run("renderSettingsTab = () => {}; beginDetailedRun('generation');");
    const id = h.run('detailedRun.id'); h.mock(() => h.response(200,{text:'OK'}));
    await h.run("testProviderChannel('primary')");
    assert.equal(h.calls.length,1); assert.deepEqual(h.calls[0].messages,[{role:'user',content:'Reply with OK only.'}]);
    assert.equal(h.run('detailedRun.id'),id); assert.equal(h.run("providerConnectionResults.get('primary').message"),'连接成功，已收到最终文本。');
});

test('manual model IDs remain selectable when absent from the remote list', () => {
    const h = harness();
    const html = h.run("dualApiModelChoicesHtml(settings.dualApi, ['remote-only'], {}, '')");
    assert.ok(html.includes('first')); assert.ok(html.includes('second')); assert.ok(html.includes('remote-only'));
});

test('manual model selections survive refresh and obsolete discovery results are ignored', async () => {
    const h = harness();
    h.run("updateDualApiModelControl = () => {}; markDirty = () => {}; fetchDualApiModelList = () => new Promise(resolve => { globalThis.resolveModels = resolve; });");
    const pending = h.run('fetchDualApiModels({force:true})');
    h.run('resetDualApiModelState()'); h.scope.resolveModels(['remote-only']); await pending;
    assert.equal(h.run('dualApiModels.length'),0); assert.deepEqual(h.settings.dualApi.models,['first','second','third']);
    h.run("fetchDualApiModelList = async () => ['remote-only'];"); await h.run('fetchDualApiModels({force:true})');
    assert.deepEqual(h.settings.dualApi.models,['first','second','third']);
});

test('imported greetings and ordinary code fences remain untouched', async () => {
    const h = harness(); const original = '```html\n<div>greeting</div>\n```';
    h.context.chat = [{is_user:false,mes:original}];
    await h.run('handleMessageReceived(0)'); assert.equal(h.context.chat[0].mes,original);
    h.scope.original = original;
    assert.equal(h.run('normalizeModelXmlText(original).source'),original);
});

test('provider controls cover all providers on primary and fallback channels without requests', () => {
    const h = harness();
    for (const key of ['primary','fallback-id']) {
        const html = h.run(`providerControlsHtml(settings.dualApi, '${key}')`);
        for (const id of Object.keys(adapters.API_PROVIDERS)) assert.ok(html.includes(`value="${id}"`));
        assert.ok(html.includes(`data-stsc-models="${key}"`)); assert.ok(html.includes(`data-stsc-probe="${key}"`));
    }
    assert.equal(h.calls.length,0);
});

test('manager renders every tab with populated questions and references', () => {
    const html = new Map();
    const chain = new Proxy({}, { get: (_, key) => key === 'length' ? 0 : () => chain });
    const scope = vm.createContext({
        ...adapters, console, structuredClone, AbortController, URL, Blob,
        jQuery() {},
        $(selector) { return new Proxy({}, { get: (_, key) => key === 'length' ? 0 : key === 'html' ? value => { html.set(selector, value); return chain; } : () => chain }); },
        SillyTavern: { getContext: () => ({ extensionSettings: {}, chat: [] }) },
        setTimeout() {}, clearTimeout() {},
        document: { getElementById() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; } },
        window: { innerWidth: 1200, innerHeight: 800, matchMedia: () => ({matches:false}) },
    });
    vm.runInContext(source, scope);
    vm.runInContext(`
        const fixture = structuredClone(DEFAULT_SETTINGS);
        fixture.presets = [createBuiltInGeneralPreset()];
        fixture.references = [{id:'ref',name:'REFERENCE_SENTINEL',type:'restriction',enabled:true,scope:'global',content:'REFERENCE_CONTENT',position:'chat',depth:0,role:'system'}];
        fixture.temporaryInstructions = [{id:'temp',name:'COMMAND_SENTINEL',content:'COMMAND_CONTENT'}];
        fixture.dualApi.fallbacks = [{id:'fallback',provider:'custom',endpoint:'https://example.test/v1',models:['test-model'],apiKey:''}];
        fixture.mode = 'dual_api';
        normalizeSettings = () => fixture;
        initialized = true;
        renderAll();
    `, scope);
    for (const tab of ['status','latest','presets','references','temporary','settings','appearance','updates']) {
        assert.ok(html.get('#stsc_tab_' + tab)?.length > 100, tab + ' must render');
    }
    assert.ok(html.get('#stsc_tab_updates').includes('尚未检查远程版本'));
    assert.ok(html.get('#stsc_tab_presets').includes('data-question-id'));
    assert.ok(html.get('#stsc_tab_references').includes('REFERENCE_SENTINEL'));
    assert.ok(!html.get('#stsc_tab_presets').includes('data-stsc-provider'));
    assert.ok(!html.get('#stsc_tab_references').includes('data-stsc-provider'));
});

test('background and forced non-user update checks perform no network requests', async () => {
    const h = harness();
    h.scope.fetch = () => { throw Error('Unexpected update network request'); };
    h.run("getInstalledExtensionType = () => { throw Error('Unexpected extension lookup'); };");
    await h.run('checkForPluginUpdate()');
    await h.run('checkForPluginUpdate({force:true})');
    assert.equal(h.run('updateCheckInFlight'), false);
    assert.equal(JSON.parse(fs.readFileSync(require('node:path').join(__dirname, '../manifest.json'), 'utf8')).auto_update, false);
    assert.ok(!source.includes('updatePollTimer'));
    assert.ok(!source.includes('setTimeout(() => void checkForPluginUpdate'));
});

test('existing general presets inherit independent API setups; character presets do not bind APIs', () => {
    const h = harness();
    h.run(`settings.presets = [{id:'a',kind:'general'}, {id:'b',kind:'general'}, {id:'c',kind:'character'}];
        settings.generalPresetId = 'a'; syncPresetApiConfig(settings);`);
    assert.equal(h.run('settings.apiConfigPresetId'), 'a');
    assert.equal(h.run('settings.presets[0].apiConfig.dualApi.apiKey'), 'private-test-key');
    assert.equal(h.run('settings.presets[2].apiConfig'), undefined);
    h.run("settings.dualApi.models.push('new'); syncPresetApiConfig(settings);");
    assert.ok(!h.run('settings.presets[1].apiConfig.dualApi.models').includes('new'));
    assert.equal(h.run('syncPresetApiConfig(settings)'), false);
});

test('activating general presets restores mode, credentials, fallback channels, order and parameters', () => {
    const h = harness();
    h.run(`settings.presets = [{id:'a',kind:'general'}, {id:'b',kind:'general'}];
        settings.generalPresetId = 'a'; syncPresetApiConfig(settings);
        settings.dualApi.fallbacks = [{id:'fallback-a',provider:'claude',apiKey:'fallback-secret',models:['m2','m1'],enabled:true}];
        settings.dualApi.primaryIndex = 1; settings.dualApi.timeoutSeconds = 240;
        activateGeneralPreset(settings, settings.presets[1]);`);
    assert.equal(h.settings.dualApi.apiKey, 'private-test-key');
    assert.equal(h.settings.dualApi.fallbacks.length, 0);
    h.run(`settings.mode = 'single'; settings.dualApi.apiKey = 'b-secret';
        activateGeneralPreset(settings, settings.presets[0]);`);
    assert.equal(h.settings.mode, 'dual_api');
    assert.equal(h.settings.dualApi.timeoutSeconds, 240);
    assert.equal(h.settings.dualApi.primaryIndex, 1);
    assert.equal(h.settings.dualApi.fallbacks[0].apiKey, 'fallback-secret');
    assert.deepEqual(Array.from(h.settings.dualApi.fallbacks[0].models), ['m2','m1']);
    h.run('activateGeneralPreset(settings, settings.presets[1])');
    assert.equal(h.settings.mode, 'single'); assert.equal(h.settings.dualApi.apiKey, 'b-secret');
    // Disabling general questions and switching characters must not select a different API owner.
    h.run(`settings.generalEnabled = false; settings.characterEnabled = true;
        settings.presets.push({id:'c',kind:'character',apiConfig:{mode:'dual_api',dualApi:{apiKey:'wrong'}}});
        activateGeneralPreset(settings, settings.presets[2]); syncPresetApiConfig(settings);`);
    assert.equal(h.settings.dualApi.apiKey, 'b-secret');
});

test('deleting active preset restores the remaining preset without copying deleted credentials', () => {
    const h = harness();
    h.run(`settings.presets = [{id:'a',kind:'general'}, {id:'b',kind:'general'}];
        settings.generalPresetId = 'a'; syncPresetApiConfig(settings);
        settings.dualApi.apiKey = 'deleted-secret'; syncPresetApiConfig(settings);
        settings.presets.shift(); settings.generalPresetId = 'b'; syncPresetApiConfig(settings);`);
    assert.equal(h.settings.dualApi.apiKey, 'private-test-key');
    assert.equal(h.settings.apiConfigPresetId, 'b');
});

test('import binds current local APIs and ignores supplied credentials; export contains no API data', async () => {
    const h = harness();
    h.run(`settings.ui = {}; settings.presets = [createPreset('existing', 'general')];
        settings.generalPresetId = settings.presets[0].id; syncPresetApiConfig(settings);
        markDirty = () => syncPresetApiConfig(settings);`);
    const payload = h.run(`makePresetExportPayload({name:'imported',kind:'general',enabled:true,
        questions:[{text:'question',type:'open',length:'standard',enabled:true}],apiConfig:{apiKey:'hidden'}})`);
    assert.ok(!JSON.stringify(payload).includes('apiConfig'));
    payload.preset.apiConfig = {mode:'single',dualApi:{apiKey:'foreign-secret'}};
    h.scope.importFile = {size:500,text:async()=>JSON.stringify(payload)};
    await h.run('importPresetFile(importFile)');
    assert.equal(h.settings.presets.length, 2);
    assert.equal(h.settings.presets[1].apiConfig.dualApi.apiKey, 'private-test-key');
    assert.equal(h.settings.generalPresetId, h.settings.presets[0].id);
    assert.ok(!JSON.stringify(h.run('makePresetExportPayload(settings.presets[1])')).includes('private-test-key'));
});

test('draft API switching is isolated and saving persists the matching owner', () => {
    const h = harness();
    h.run(`settings.presets = [{id:'a',kind:'general'}, {id:'b',kind:'general'}];
        settings.generalPresetId = 'a'; syncPresetApiConfig(settings);
        updateSaveState = () => {}; applyTheme = () => {}; saveSettings = () => {};
        beginEditSession(); editDraft.dualApi.apiKey = 'draft-a'; markDirty();
        activateGeneralPreset(editDraft, editDraft.presets[1]); editDraft.dualApi.apiKey = 'draft-b'; markDirty();`);
    assert.equal(h.settings.dualApi.apiKey, 'private-test-key');
    h.run('discardEditDraft()');
    assert.equal(h.run('editDraft.generalPresetId'), 'a');
    assert.equal(h.run('editDraft.dualApi.apiKey'), 'private-test-key');
    h.run(`activateGeneralPreset(editDraft, editDraft.presets[1]); editDraft.dualApi.apiKey = 'saved-b';
        markDirty(); commitEditDraft({notify:false});`);
    const saved = h.context.extensionSettings.sillytavern_self_check;
    assert.equal(saved.generalPresetId, 'b'); assert.equal(saved.apiConfigPresetId, 'b');
    assert.equal(saved.presets[1].apiConfig.dualApi.apiKey, 'saved-b');
});

test('switching API preset invalidates pending model discovery and probe results', async () => {
    const h = harness();
    h.run(`settings.presets = [{id:'a',kind:'general'}, {id:'b',kind:'general'}];
        settings.generalPresetId = 'a'; syncPresetApiConfig(settings);
        updateDualApiModelControl = () => {}; markDirty = () => {};
        fetchDualApiModelList = () => new Promise(resolve => { globalThis.resolveList = resolve; });`);
    const pending = h.run('fetchDualApiModels({force:true})');
    h.run(`providerConnectionResults.set('primary',{message:'old result'});
        activateGeneralPreset(settings, settings.presets[1]);`);
    h.scope.resolveList(['stale-model']); await pending;
    assert.equal(h.run('dualApiModels.length'), 0);
    assert.equal(h.run('providerConnectionResults.size'), 0);
});


test('saved preset bindings survive full normalization and reload', () => {
    const h = harness();
    h.run(`normalizeSettings = realNormalizeSettings;
        const saved = normalizeSettings();
        const first = saved.presets.find(p => p.id === saved.generalPresetId);
        const second = createPreset('second', 'general'); saved.presets.push(second);
        syncPresetApiConfig(saved);
        saved.dualApi.apiKey = 'first-secret'; saved.dualApi.timeoutSeconds = 300;
        activateGeneralPreset(saved, second);
        saved.dualApi.apiKey = 'second-secret'; syncPresetApiConfig(saved);
        globalThis.firstId = first.id;
        globalThis.reloaded = JSON.parse(JSON.stringify(saved));`);
    h.context.extensionSettings.sillytavern_self_check = h.scope.reloaded;
    h.run(`const restored = normalizeSettings();
        activateGeneralPreset(restored, restored.presets.find(p => p.id === firstId));
        normalizeSettings();`);
    const saved = h.context.extensionSettings.sillytavern_self_check;
    assert.equal(saved.dualApi.apiKey, 'first-secret');
    assert.equal(saved.dualApi.timeoutSeconds, 300);
    assert.equal(saved.presets.find(p => p.name === 'second').apiConfig.dualApi.apiKey, 'second-secret');
});

function qrHarness() {
    const h = harness();
    const notices = [];
    h.scope.toastr = Object.fromEntries(['success','warning','error'].map(level => [level, (message, title, options) => notices.push({level,message,options})]));
    h.run(`settings.presets = [createPreset('1.0','general'), createPreset('2.0','general')];
        settings.generalPresetId = settings.presets[0].id; settings.generalEnabled = true;
        syncPresetApiConfig(settings); settings.presets[1].apiConfig.dualApi.apiKey = 'second-secret';
        settings.enabled = false; saveSettings = () => { globalThis.savedCount = (globalThis.savedCount || 0) + 1; };
        clearRuntimePrompts = () => {};`);
    let command;
    h.context.SlashCommandParser = {addCommandObject(value) { command = value; }};
    h.context.SlashCommand = {fromProps: value => value};
    h.context.SlashCommandArgument = {fromProps: value => value};
    h.context.ARGUMENT_TYPE = {STRING:'string'};
    h.context.getRequestHeaders = () => ({'Content-Type':'application/json'});
    const sets = new Map();
    const api = {
        settings: {isEnabled:false,config:{setList:[]},save() {}},
        getSetByName: name => sets.get(name),
        getQrByLabel: (name,label) => sets.get(name)?.qrList.find(q => q.label === label),
        async createSet(name, options) { const set = {name,...options,qrList:[],save:async()=>{}}; sets.set(name,set); return set; },
        createQuickReply(name,label,props) { const qr = {label,...props}; sets.get(name).qrList.push(qr); return qr; },
        updateQuickReply(name,label,props) { const qr=api.getQrByLabel(name,label); Object.assign(qr,props); return qr; },
        addGlobalSet(name,isVisible) { const set=sets.get(name); if (!api.settings.config.setList.some(x=>x.set===set)) api.settings.config.setList.push({set,isVisible}); },
    };
    h.scope.quickReplyApi = api;
    const writes=[];
    h.scope.fetch = async (url, init) => { writes.push({url,body:JSON.parse(init.body)}); return {ok:true}; };
    return {...h,notices,api,sets,writes,getCommand:()=>command};
}

test('native QR command enables 1.0, toggles off, switches to 2.0 with its API and notifies at top', () => {
    const h=qrHarness(); h.run('registerPresetQrCommand()');
    const command=h.getCommand(); assert.equal(command.name,'stsc-preset-toggle');
    const [a,b]=h.settings.presets;
    const click=p=>command.callback({},encodeURIComponent(p.id));
    assert.equal(click(a),''); assert.equal(h.settings.enabled,true);
    assert.equal(h.settings.dualApi.apiKey,'private-test-key');
    click(a); assert.equal(h.settings.enabled,false);
    click(a); click(b); assert.equal(h.settings.enabled,true);
    assert.equal(h.settings.generalPresetId,b.id); assert.equal(h.settings.dualApi.apiKey,'second-secret');
    click(b); assert.equal(h.settings.enabled,false);
    assert.equal(h.notices.length,5);
    assert.ok(h.notices.every(n=>n.options.positionClass==='toast-top-center' && n.options.escapeHtml));
    assert.equal(h.calls.length,0);
});

test('QR ID survives rename and deleted presets, dirty drafts and active runs do not change configuration', () => {
    const h=qrHarness(); const id=h.settings.presets[0].id; h.scope.id=id;
    h.settings.presets[0].name='renamed'; h.run('togglePresetFromQr(id)');
    assert.ok(h.notices.at(-1).message.includes('renamed'));
    h.run('editDirty = true; togglePresetFromQr(id)'); assert.equal(h.settings.enabled,true);
    h.run('editDirty = false; dualApiBusy = true; togglePresetFromQr(id)'); assert.equal(h.settings.enabled,true);
    h.run('dualApiBusy = false; pendingRun = {}; togglePresetFromQr(id)'); assert.equal(h.settings.enabled,true);
    h.run('pendingRun = null; settings.presets.shift(); togglePresetFromQr(id)'); assert.equal(h.settings.enabled,true);
    assert.equal(h.notices.at(-1).level,'warning');
});

test('QR enables a disabled general preset and refreshes a clean editor draft', () => {
    const h=qrHarness();
    h.run(`settings.enabled = true; settings.generalEnabled = false; settings.presets[0].enabled = false;
        editDraft = clone(settings); togglePresetFromQr(settings.presets[0].id);`);
    assert.equal(h.settings.enabled,true); assert.equal(h.settings.generalEnabled,true);
    assert.equal(h.settings.presets[0].enabled,true);
    assert.equal(h.run('editDraft.enabled'),true);
    h.run('togglePresetFromQr(settings.presets[1].id)');
    assert.equal(h.run('editDraft.generalPresetId'),h.settings.presets[1].id);
    assert.equal(h.run('editDraft.dualApi.apiKey'),'second-secret');
});

test('creates multiple native named QR buttons containing only preset IDs, enables visible global set', async () => {
    const h=qrHarness();
    assert.equal(await h.run("createPresetQr(settings.presets[0].id, '1.0')"),true);
    const set=[...h.sets.values()][0];
    h.api.settings.config.setList[0].isVisible=false;
    assert.equal(await h.run("createPresetQr(settings.presets[1].id, '2.0')"),true);
    assert.equal(set.qrList.length,2);
    assert.equal(set.qrList[0].message,'/stsc-preset-toggle '+encodeURIComponent(h.settings.presets[0].id));
    assert.equal(set.disableSend,false); assert.equal(set.injectInput,false);
    assert.equal(h.api.settings.isEnabled,true);
    assert.equal(h.api.settings.config.setList.length,1);
    assert.equal(h.api.settings.config.setList[0].isVisible,true);
    assert.ok(!JSON.stringify(h.writes).includes('private-test-key'));
    assert.ok(!JSON.stringify(h.writes).includes('second-secret'));
    const original = set.qrList[0];
    original.icon='fa-star'; original.showLabel=false;
    assert.equal(await h.run("createPresetQr(settings.presets[1].id, ' 1.0 ')"),true);
    assert.equal(set.qrList[0],original);
    assert.equal(original.icon,'fa-star'); assert.equal(original.showLabel,false);
    assert.equal(original.message,'/stsc-preset-toggle '+encodeURIComponent(h.settings.presets[1].id));
    assert.ok(original.title.includes('2.0'));
    assert.ok(h.notices.at(-1).message.includes('已覆盖 QR“1.0”'));
    assert.equal(h.notices.at(-1).options.positionClass,'toast-top-center');
    assert.equal(h.writes.at(-1).body.qrList[0].message,original.message);
    h.getCommand().callback({},encodeURIComponent(h.settings.presets[1].id));
    assert.equal(h.settings.generalPresetId,h.settings.presets[1].id);
    assert.equal(h.settings.dualApi.apiKey,'second-secret');
    assert.equal(set.qrList.length,2);
});

test('QR creation handles unavailable native extension, unsaved presets, save failure and duplicate clicks', async () => {
    const h=qrHarness();
    h.scope.quickReplyApi=null;
    assert.equal(await h.run("createPresetQr(settings.presets[0].id,'test')"),false);
    h.scope.quickReplyApi=h.api;
    h.run('editDirty=true');
    assert.equal(await h.run("createPresetQr(settings.presets[0].id,'test')"),false);
    h.run('editDirty=false');
    h.scope.fetch=async()=>({ok:false});
    assert.equal(await h.run("createPresetQr(settings.presets[0].id,'test')"),false);
    assert.equal(h.notices.at(-1).level,'error');
    let resolveSave;
    h.scope.fetch=()=>new Promise(resolve=>{resolveSave=resolve;});
    const pending=h.run("createPresetQr(settings.presets[0].id,'next')");
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(await h.run("createPresetQr(settings.presets[0].id,'next')"),false);
    resolveSave({ok:true}); assert.equal(await pending,true);
});

test('handoff fallback uses explicit field, short leading title, then original full text', () => {
    const h=harness();
    h.scope.q={text:'【硬事实】完整的方法论正文',handoffText:'  一句话题意  '};
    assert.equal(h.run('getQuestionHandoffText(q)'),'一句话题意');
    h.scope.q.handoffText='  '; assert.equal(h.run('getQuestionHandoffText(q)'),'【硬事实】');
    h.scope.q.text='没有可靠标题的完整问题'; assert.equal(h.run('getQuestionHandoffText(q)'),h.scope.q.text);
    assert.equal(h.run('getQuestionHandoffText({})'),'');
});

test('12 reviewer questions stay full while both handoff formats retain exact answer mapping and omit evidence', () => {
    const h=harness();
    h.run(`questions.splice(0, questions.length, ...Array.from({length:12},(_,i)=>({id:'stable-'+i,text:'FULL_METHODOLOGY_'+i,handoffText:'HANDOFF_'+i,enabled:true,requireEvidence:true})));
        globalThis.rawXml='<stsc_self_check>'+questions.map((q,i)=>'<item id="q'+(i+1)+'"><answer>ANSWER_'+i+'\\nsecond line</answer><evidence>EVIDENCE_'+i+'</evidence></item>').join('')+'</stsc_self_check>';
        globalThis.parsedCheck=parseModelOutput(rawXml,questions);`);
    const before=h.run('buildDualApiMessages([], questions, [], [], settings)');
    const old=h.run('buildDualApiMessages([], questions.map(({handoffText,...q})=>q), [], [], settings)');
    assert.deepEqual(JSON.parse(JSON.stringify(before)),JSON.parse(JSON.stringify(old)));
    for(const transform of [false,true]) {
        h.settings.dualApi.transformFormat=transform;
        const output=h.run('buildDualApiHandoffInjection(questions, parsedCheck, settings)');
        assert.ok(output.includes(h.run('buildDualApiAdjudicationPrompt()')));
        for(let i=0;i<12;i++) {
            assert.ok(JSON.stringify(before).includes('FULL_METHODOLOGY_'+i));
            assert.ok(output.includes('HANDOFF_'+i)); assert.ok(output.includes('ANSWER_'+i));
            assert.ok(!output.includes('FULL_METHODOLOGY_'+i)); assert.ok(!output.includes('EVIDENCE_'+i));
            const ui=h.run(`renderAnswerCard(parsedCheck.answers[${i}],${i})`);
            assert.ok(ui.includes('FULL_METHODOLOGY_'+i)); assert.ok(ui.includes('EVIDENCE_'+i));
            if(!transform) assert.ok(output.includes(`Q${i+1}：HANDOFF_${i}\nA${i+1}：ANSWER_${i}\nsecond line`));
        }
        h.run('questions[4].enabled=false');
        const filtered=h.run('buildDualApiHandoffInjection(questions, parsedCheck, settings)');
        assert.ok(!filtered.includes('HANDOFF_4')); assert.ok(filtered.includes('HANDOFF_5'));
        h.run('questions[4].enabled=true');
    }
});

test('live main injection and captured main request exclude full reviewer questions and evidence', async () => {
    const h=harness();
    h.run("questions[0].handoffText='HANDOFF_A'; questions[1].handoffText='HANDOFF_B';");
    h.mock(()=>h.response(200,{text:h.good}));
    await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
    assert.ok(JSON.stringify(h.calls[0]).includes('first question'));
    const text=h.run("runtimePromptTexts.get('stsc_dual_main')");
    assert.ok(text.includes('HANDOFF_A')); assert.ok(text.includes('A2：B'));
    assert.ok(!text.includes('first question')); assert.ok(!text.includes('A2依据'));
    h.scope.mainText=text;
    h.run("captureRealRequest({messages:[{role:'assistant',content:mainText}],model:'main'})");
    assert.ok(h.run('JSON.stringify(detailedRun.mainRequest)').includes('HANDOFF_A'));
    assert.ok(!h.run('JSON.stringify(detailedRun.mainRequest)').includes('first question'));
});

test('supplement and exhausted dual API fallback use handoff text; single mode retains full questions', async () => {
    for(const kind of ['partial','failed','single']) {
        const h=harness(); h.run("questions[0].handoffText='SHORT_A'; questions[1].handoffText='SHORT_B';");
        h.mock(()=>h.response(kind==='failed'?500:200,{text:'<stsc_self_check><item id="q2"><answer>B</answer><evidence>SECRET_EVIDENCE</evidence></item></stsc_self_check>'}));
        if(kind==='single') h.settings.mode='single';
        await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
        const text=h.run("[...runtimePromptTexts.values()].join('\\n')");
        if(kind==='single') assert.ok(text.includes('first question'));
        else {assert.ok(text.includes('SHORT_A')); assert.ok(!text.includes('first question')); assert.ok(!text.includes('second question')); assert.ok(!text.includes('SECRET_EVIDENCE'));}
    }
});

test('handoff field survives normalize, clone and preset export/import without a format bump', async () => {
    const h=harness();
    h.run(`settings.ui={}; const preset=createPreset('handoff-test','general');
        const q=createQuestion('FULL'); q.handoffText='SHORT'; preset.questions=[q];
        settings.presets=[preset]; settings.generalPresetId=preset.id;
        normalizeQuestion(q); globalThis.exported=makePresetExportPayload(clone(preset));
        markDirty=()=>{};`);
    assert.equal(h.scope.exported.preset.questions[0].handoffText,'SHORT');
    h.scope.importFile={size:500,text:async()=>JSON.stringify(h.scope.exported)};
    await h.run('importPresetFile(importFile)');
    assert.equal(h.settings.presets[1].questions[0].handoffText,'SHORT');
    assert.equal(h.settings.presets[1].questions[0].text,'FULL');
    delete h.scope.exported.preset.questions[0].handoffText;
    assert.equal(h.run('validateImportedPresetPayload(exported).questions[0].handoffText'),'');
});

test('replay test logs the same handoff builder while retaining full reviewer request and UI evidence', async () => {
    const h=harness();
    h.run(`questions[0].handoffText='REPLAY_A'; questions[1].handoffText='REPLAY_B';
        latestSnapshot={chatId:'chat-a',timestamp:Date.now(),removedInjections:0,messages:[{role:'user',content:'REAL_INPUT'}]};`);
    h.mock(()=>h.response(200,{text:h.good}));
    await h.run('testDualApiSelfCheckOnly()');
    assert.equal(h.run('detailedRun.status'),'test_completed');
    assert.equal(h.run('detailedRun.mainHandoffPreview'),h.run('buildDualApiHandoffInjection(questions,parseModelOutput('+JSON.stringify(h.good)+',questions),settings)'));
    assert.ok(JSON.stringify(h.calls[0]).includes('first question'));
    assert.ok(h.run('lastTestResult').includes('依据：E'));
});

test('channel plan attempts models 1/2 per enabled channel, skips model 3, honors channel order', async () => {
    const h=harness();
    h.settings.dualApi.fallbacks=[
        {id:'b',endpoint:'https://b.test/v1',models:['b1','b2','b3']},
        {id:'off',endpoint:'https://off.test/v1',models:['off'],enabled:false},
        {id:'c',endpoint:'https://c.test/v1',models:['c1']},
    ];
    h.settings.dualApi.primaryIndex=1;
    h.mock(()=>h.response(503,{error:'unavailable'}));
    await assert.rejects(h.call());
    assert.deepEqual(h.calls.map(c=>c.model),['b1','b1','b2','b2','c1','c1','first','first','second','second']);
});

test('stop option aborts generation and clears all plugin injections after failures or incomplete answers', async () => {
    for(const incomplete of [false,true]) {
        const h=harness(); h.settings.dualApi.failureMode='stop';
        h.settings.dualApi.fallbacks=[{id:'b',endpoint:'https://b.test/v1',models:['b1','b2']}];
        h.mock(()=>incomplete?h.response(200,{text:'<stsc_self_check><item id="q1"><answer>A</answer></item></stsc_self_check>'}):h.response(503,{error:'down'}));
        let aborts=0; h.scope.abortMain=()=>aborts++;
        await h.run("sillyTavernSelfCheckInterceptor([],0,abortMain,'normal')");
        assert.equal(aborts,1); assert.equal(h.run('pendingRun'),null);
        assert.equal(h.run('runtimePromptTexts.size'),0);
        assert.equal(h.run('detailedRun.decision'),'stop_generation');
        assert.equal(h.calls.length,8);
    }
});

test('streaming resets inactivity timeout on received chunks and passes only final text to parsing', async () => {
    const h=harness();
    let streamController;
    const body=new ReadableStream({start(controller){streamController=controller;}});
    const encoder=new TextEncoder();
    const tick=()=>new Promise(resolve=>setImmediate(resolve));
    h.scope.fetch=async(_url,init)=>{
        const request=JSON.parse(init.body); assert.equal(request.stream,true);
        init.signal.addEventListener('abort',()=>streamController.error(new Error('aborted')));
        return {ok:true,status:200,headers:{get:()=> 'text/event-stream'},body};
    };
    const pending=h.call(); await tick();
    const firstId=[...h.timers.keys()][0];
    streamController.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"not-an-answer"}}]}\n\n')); await tick();
    assert.ok(!h.timers.has(firstId)); assert.equal(h.timers.size,1);
    streamController.enqueue(encoder.encode('data: '+JSON.stringify({choices:[{delta:{content:h.good}}]})+'\n\n')); await tick();
    streamController.enqueue(encoder.encode('data: [DONE]\n\n'));
    const result=await pending;
    assert.equal(result.text,h.good); assert.equal(h.timers.size,0);
});

test('silent stream timeout never switches channel and obeys stop mode', async () => {
    const h=harness(); h.settings.dualApi.failureMode='stop';
    let streamController,aborts=0;
    h.scope.abortMain=()=>aborts++;
    h.scope.fetch=async(_url,init)=>{
        const body=new ReadableStream({start(controller){streamController=controller;}});
        init.signal.addEventListener('abort',()=>streamController.error(new Error('aborted')));
        return {ok:true,status:200,headers:{get:()=> 'text/event-stream'},body};
    };
    const pending=h.run("sillyTavernSelfCheckInterceptor([],0,abortMain,'normal')");
    await new Promise(resolve=>setImmediate(resolve));
    [...h.timers.values()].find(t=>t.ms===120000).fn(); await pending;
    assert.equal(aborts,1); assert.equal(h.run('detailedRun.attempts.length'),1);
    assert.equal(h.run('runtimePromptTexts.size'),0);
});

test('per-channel model limits repeat each included model exactly twice', async () => {
    const h=harness(); h.settings.dualApi.maxAttempts=3;
    h.settings.dualApi.fallbacks=[{id:'b',endpoint:'https://b.test/v1',models:['b1','b2'],maxAttempts:4},{id:'c',endpoint:'https://c.test/v1',models:['c1'],maxAttempts:1}];
    h.mock(()=>h.response(503,{error:'down'})); await assert.rejects(h.call());
    assert.deepEqual(h.calls.map(c=>c.model),['first','first','second','second','third','third','b1','b1','b2','b2','c1','c1']);
    assert.equal(h.run('channelAttemptLimit({})'),2);
    assert.equal(h.run('channelAttemptLimit({maxAttempts:99})'),10);
    assert.equal(h.run('channelAttemptLimit({maxAttempts:0})'),1);
    assert.equal(h.run('channelAttemptLimit({maxAttempts:"invalid"})'),2);
});

test('model reorder keeps exact membership, changes execution order, and rejects stale lists', () => {
    const h=harness();
    assert.equal(h.run("applySelectedModelOrder(settings.dualApi,['third','first','second'])"),true);
    assert.deepEqual(Array.from(h.run('channelPlannedModels(settings.dualApi)')),['third','third','first','first']);
    assert.equal(h.run("applySelectedModelOrder(settings.dualApi,['third','first','first'])"),false);
    assert.equal(h.run("applySelectedModelOrder(settings.dualApi,['unknown','first','second'])"),false);
});

test('attempt budgets survive normalization and preset switching without sharing configurations', () => {
    const h=harness();
    h.run(`normalizeSettings=realNormalizeSettings;
        const current=normalizeSettings();
        current.dualApi.maxAttempts=4;
        current.dualApi.fallbacks=[{id:'b',endpoint:'https://b.test/v1',models:['b1'],maxAttempts:7}];
        const next=createPreset('next'); current.presets.push(next); syncPresetApiConfig(current);
        activateGeneralPreset(current,next); current.dualApi.maxAttempts=1; current.dualApi.fallbacks[0].maxAttempts=2;
        normalizeSettings(); activateGeneralPreset(current,current.presets[0]); normalizeSettings();`);
    assert.equal(h.settings.dualApi.maxAttempts,4);
    assert.equal(h.settings.dualApi.fallbacks[0].maxAttempts,7);
});


test('custom channel names reach candidate results and defaults stay compatible', async () => {
    const h = harness();
    h.settings.dualApi.name = ' 常用站 ';
    h.settings.dualApi.maxAttempts = 1;
    h.settings.dualApi.fallbacks = [{id:'b',name:'备用直连',endpoint:'https://b.test/v1',models:['b1']}];
    assert.equal(h.run('getDualApiCandidates(settings.dualApi)[0].apiName'), '常用站');
    h.mock(n => n <= 2 ? h.response(503,{error:'down'}) : h.response(200,{text:h.good}));
    const result = await h.call();
    assert.equal(result.apiName, '备用直连');
    assert.equal(h.run('channelDisplayName({})'), '主API配置');
    assert.equal(h.run("channelDisplayName({name:'  '},2)"), '备用API 2');
});

test('channel names survive normalization and independent general preset switching', () => {
    const h = harness();
    h.run(`normalizeSettings=realNormalizeSettings;
        const current=normalizeSettings();
        current.dualApi.name=' 常用站 ';
        current.dualApi.fallbacks=[{id:'b',name:' 备用直连 ',endpoint:'https://b.test/v1',models:['b1']}];
        normalizeSettings();
        const next=createPreset('next'); current.presets.push(next); syncPresetApiConfig(current);
        activateGeneralPreset(current,next);
        current.dualApi.name='另一套主站'; current.dualApi.fallbacks[0].name='另一套备用站';
        normalizeSettings(); activateGeneralPreset(current,current.presets[0]); normalizeSettings();`);
    assert.equal(h.settings.dualApi.name,'常用站');
    assert.equal(h.settings.dualApi.fallbacks[0].name,'备用直连');
});


test('QR overwrite reports save failure and refuses unsupported update without duplicating buttons', async () => {
    const h=qrHarness();
    await h.run("createPresetQr(settings.presets[0].id,'A')");
    const set=[...h.sets.values()][0];
    const originalMessage=set.qrList[0].message;
    const update=h.api.updateQuickReply; delete h.api.updateQuickReply;
    assert.equal(await h.run("createPresetQr(settings.presets[1].id,'A')"),false);
    assert.equal(set.qrList[0].message,originalMessage);
    h.api.updateQuickReply=update;
    h.scope.fetch=async()=>({ok:false});
    assert.equal(await h.run("createPresetQr(settings.presets[1].id,'A')"),false);
    assert.equal(h.notices.at(-1).level,'error');
    assert.equal(set.qrList.length,1);
});


test('runtime retention trims logs only, preserves preset data and cannot be undone by stale editor draft', async () => {
    const h=harness();
    h.run(`normalizeSettings=realNormalizeSettings; normalizeSettings();
        settings.logs=Array.from({length:30},(_,i)=>({id:'log-'+i,timestamp:30-i}));
        globalThis.presetBefore=JSON.stringify(settings.presets);
        globalThis.apiBefore=JSON.stringify(settings.dualApi);
        editDraft=clone(settings); normalizeSettings();`);
    assert.equal(h.settings.logs.length,10);
    await h.run('applyRuntimeRecordLimit(3)');
    assert.equal(h.settings.logs.length,3);
    assert.equal(h.run('editDraft.logs.length'),3);
    assert.equal(h.run('JSON.stringify(settings.presets)===presetBefore'),true);
    assert.equal(h.run('JSON.stringify(settings.dualApi)===apiBefore'),true);
    assert.equal(h.run('runtimeRecordLimit({})'),10);
    assert.equal(h.run('runtimeRecordLimit({runtimeRecordLimit:-2})'),1);
});

test('log details link to their original run and escape raw provider errors', async () => {
    const h=harness();
    h.run(`normalizeSettings=realNormalizeSettings; normalizeSettings();
        addRuntimeLog=${source.match(/function addRuntimeLog[\s\S]*?\n}/)[0]};
        renderLogBadge=()=>{};
        beginDetailedRun('generation');
        addRuntimeLog('error','自检API','FULL ERROR private-test-key','full handling');`);
    const log=h.settings.logs[0];
    assert.equal(log.runId,h.run('detailedRun.id'));
    assert.ok(!log.detailMessage.includes('private-test-key'));
    h.scope.detail={startedAt:Date.now(),status:'failed',attempts:[{label:'站点 / model-x',httpStatus:429,error:'<script>bad</script>',rawResponse:'original failure',elapsedMs:1234}]};
    const html=h.run('runDetailHtml(detail)');
    assert.ok(html.includes('model-x')); assert.ok(html.includes('429')); assert.ok(html.includes('1.2 秒'));
    assert.ok(html.includes('&lt;script&gt;')); assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('original failure'));
});


test('SSE mislabeled as JSON is decoded before parsing and stops after first success', async () => {
    const h=harness(); let calls=0;
    const raw=': PING\n\ndata: '+JSON.stringify({choices:[{delta:{content:h.good}}]})+'\n\ndata: [DONE]\n\n';
    const bytes=new TextEncoder().encode(raw);
    h.scope.fetch=async()=>{calls++;return new Response(new ReadableStream({start(c){for(const byte of bytes)c.enqueue(Uint8Array.of(byte));c.close();}}),{headers:{'content-type':'application/json'}});};
    const result=await h.call();
    assert.equal(result.text,h.good); assert.equal(calls,1);
});

test('completed empty SSE retries next model but interrupted SSE never retries', async () => {
    for(const done of [true,false]) {
        const h=harness(); let calls=0;
        h.scope.fetch=async()=>{calls++;return new Response(calls===1 ? (done?'data: [DONE]\n\n':': PING\n\n') : JSON.stringify({text:h.good}),{headers:{'content-type':'text/plain'}});};
        if(done) {const result=await h.call();assert.equal(result.text,h.good);assert.equal(calls,2);}
        else {await assert.rejects(h.call());assert.equal(calls,1);}
    }
});


test('leading blank SSE chunks and id fields do not force JSON fallback', async () => {
    const h=harness(); let calls=0;
    const raw='\n\nid: example\n\ndata: '+JSON.stringify({choices:[{delta:{content:h.good}}]})+'\n\ndata: [DONE]\n\n';
    const bytes=new TextEncoder().encode(raw);
    h.scope.fetch=async()=>{calls++;return new Response(new ReadableStream({start(c){for(const byte of bytes)c.enqueue(Uint8Array.of(byte));c.close();}}),{headers:{'content-type':'text/plain'}});};
    assert.equal((await h.call()).text,h.good); assert.equal(calls,1);
});

test('copy diagnosis distinguishes live and run versions, redacts keys and omits request prompt', async () => {
    const h=harness();
    h.scope.detail={version:'old-version',status:'failed',attempts:[{label:'test',request:{model:'m',stream:true,messages:[{content:'PRIVATE_PROMPT'}]},error:'private-test-key',rawResponse:'data: [DONE]',transport:'json'}]};
    const text=h.run('formatDiagnosticForCopy(detail)'); const parsed=JSON.parse(text);
    assert.equal(parsed.runVersion,'old-version'); assert.equal(parsed.currentParserVersion,'sse-sniff-4');
    assert.ok(!text.includes('PRIVATE_PROMPT')); assert.ok(!text.includes('private-test-key'));
    assert.equal(parsed.attempts[0].model,'m'); assert.equal(parsed.attempts[0].rawResponse,'data: [DONE]');
    let copied='';h.scope.navigator={clipboard:{writeText:async value=>{copied=value;}}};
    h.run('viewedDiagnosticText=formatDiagnosticForCopy(detail)'); await h.run('copyDiagnostic()');
    assert.equal(copied,text);
});

test('clipboard denial falls back to legacy copy and removes temporary textarea', async () => {
    const h=harness(); let removed=false,selected=false;
    h.scope.navigator={clipboard:{writeText:async()=>{throw Error('denied');}}};
    h.scope.document={createElement:()=>({style:{},setAttribute(){},select(){selected=true;},remove(){removed=true;}}),body:{appendChild(){}},execCommand:()=>true};
    await h.run("copyTextToClipboard('diagnosis')");
    assert.equal(selected,true);assert.equal(removed,true);
});


test('partial reply retries same model, complete retry stops the plan', async () => {
    const h=harness();
    h.mock(n=>h.response(200,{text:n===1?'<stsc_self_check><item id="q1"><answer>partial</answer></item></stsc_self_check>':h.good}));
    const result=await h.call();
    assert.deepEqual(h.calls.map(c=>c.model),['first','first']);
    assert.equal(result.text,h.good);
});

test('best coherent partial survives later explicit failures and handoff uses short questions only', async () => {
    const h=harness();
    h.run("questions[0].handoffText='SHORT_A'; questions[1].handoffText='SHORT_B'");
    h.mock(n=>n===1?h.response(200,{text:'<stsc_self_check><item id="q1"><answer>KEEP_A</answer></item></stsc_self_check>'}):h.response(503,{error:'unavailable'}));
    await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
    assert.equal(h.calls.length,4);
    const text=h.run("runtimePromptTexts.get('stsc_supplement')");
    assert.ok(text.includes('KEEP_A'));assert.ok(text.includes('SHORT_A'));assert.ok(text.includes('SHORT_B'));
    assert.ok(!text.includes('first question'));assert.ok(!text.includes('second question'));
    assert.equal(h.run('pendingRun.supplementQuestions.length'),1);
});

test('later poorer partial does not replace best response; uncertain failure stops retries', async () => {
    const h=harness();
    const better='<stsc_self_check><item id="q1"><answer>BEST</answer></item><item id="q2"><answer>B</answer></item></stsc_self_check>';
    h.mock(n=>{if(n===3)throw Error('connection lost');return h.response(200,{text:n===1?better:'<stsc_self_check><item id="q1"><answer>WORSE</answer></item></stsc_self_check>'});});
    const result=await h.call();
    assert.equal(result.text,better);assert.equal(h.calls.length,3);
});


test('failed first attempt then successful retry injects only successful answers and never aborts main generation', async () => {
    for (const failureMode of ['stop','fallback_single']) {
        for (const firstFailure of ['http','refusal','partial']) {
            const h=harness(); h.settings.dualApi.failureMode=failureMode;
            h.run("questions[0].handoffText='SHORT_A'; questions[1].handoffText='SHORT_B'");
            let aborts=0;h.scope.abortMain=()=>aborts++;
            const successful='<stsc_self_check><item id="q1"><answer>SUCCESS_A</answer></item><item id="q2"><answer>SUCCESS_B</answer><evidence>SUCCESS_EVIDENCE</evidence></item></stsc_self_check>';
            h.mock(n=>n>1?h.response(200,{text:successful}):firstFailure==='http'?h.response(503,{error:'FIRST_ERROR'}):h.response(200,{text:firstFailure==='refusal'?'FIRST_REFUSAL':'<stsc_self_check><item id="q1"><answer>FIRST_PARTIAL</answer></item></stsc_self_check>'}));
            await h.run("sillyTavernSelfCheckInterceptor([],0,abortMain,'normal')");
            assert.equal(aborts,0);assert.deepEqual(h.calls.map(c=>c.model),['first','first']);
            assert.equal(h.run('pendingRun.dualCheck'),successful);
            assert.equal(h.run('pendingRun.supplementQuestions.length'),0);
            assert.equal(h.run('detailedRun.decision'),'accepted');
            assert.equal(h.run('detailedRun.status'),'running');
            const text=h.run("runtimePromptTexts.get('stsc_dual_main')");
            assert.ok(text.includes('SUCCESS_A'));assert.ok(text.includes('SUCCESS_B'));assert.ok(text.includes('SHORT_A'));
            assert.ok(!/FIRST_ERROR|FIRST_REFUSAL|FIRST_PARTIAL|SUCCESS_EVIDENCE/.test(text));
            h.scope.mainText=text;
            h.run("captureRealRequest({messages:[{role:'assistant',content:mainText}],model:'main'})");
            assert.ok(h.run('JSON.stringify(detailedRun.mainRequest)').includes('SUCCESS_A'));
        }
    }
});


test('reviewer result is saved before main reply and survives stop without replacing completed review source', async () => {
    const h=harness();
    h.context.chatMetadata={sillytavern_self_check_latest:{timestamp:1,mode:'dual_api',chatId:'chat-a',messageId:0,answers:[]}};
    h.mock(()=>h.response(200,{text:h.good}));
    await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
    assert.equal(h.run('getLatestResult().answeredCount'),2);
    assert.equal(h.run('getLatestResult().mainGenerationStatus'),'pending');
    assert.equal(h.context.chatMetadata.sillytavern_self_check_latest.timestamp,1);
    h.run('onGenerationStopped()');
    assert.equal(h.run('getLatestResult().mainGenerationStatus'),'stopped');
    assert.equal(h.run('getLatestResult().answers[0].answer'),'A');
    assert.equal(h.context.chatMetadata.sillytavern_self_check_latest.timestamp,1);
    h.run('pendingRun=null; detailedRun=null');
    assert.equal(h.run('getLatestResult().answeredCount'),2);
});

test('stop-on-incomplete still saves available reviewer answers for last self-check page', async () => {
    const h=harness();h.context.chatMetadata={};h.settings.dualApi.failureMode='stop';
    h.mock(()=>h.response(200,{text:'<stsc_self_check><item id="q1"><answer>KEPT</answer></item></stsc_self_check>'}));
    await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
    assert.equal(h.run('getLatestResult().answers[0].answer'),'KEPT');
    assert.equal(h.run('getLatestResult().mainGenerationStatus'),'stopped');
    assert.equal(h.context.chatMetadata.sillytavern_self_check_latest,undefined);
});


test('HTTP 200 heartbeat plus bare bad_response retries in configured model order', async () => {
    const h=harness();const models=[];
    h.scope.fetch=async(_url,init)=>{
        models.push(JSON.parse(init.body).model);
        return new Response(models.length<=2 ? ': PING\n\n'+JSON.stringify({error:{message:'Please try again later',type:'new_api_error',code:'bad_response'}}) : JSON.stringify({text:h.good}));
    };
    const result=await h.call();
    assert.deepEqual(models,['first','first','second']);assert.equal(result.text,h.good);
    assert.equal(result.failedApis.length,2);
    assert.ok(result.failedApis.every(f=>f.code==='provider_failure'));
});

test('default calls each model once and honors cross-channel priorities without duplicates', async () => {
    const h=harness(); delete h.settings.dualApi.perModelAttempts;
    h.settings.dualApi.fallbacks=[{id:'backup',enabled:true,endpoint:'https://backup.test/v1',models:['other','last'],maxAttempts:1}];
    h.settings.dualApi.candidatePriority=[{channelKey:'backup',model:'last'},{channelKey:'primary',model:'second'},{channelKey:'backup',model:'last'}];
    h.mock(()=>h.response(503,{error:'overloaded'})); await assert.rejects(h.call());
    assert.deepEqual(h.calls.map(c=>c.model),['last','second','first','other']);
    h.settings.dualApi.candidatePriority=[];
    assert.deepEqual(Array.from(h.run('dualApiAttemptPlan(settings.dualApi)'),c=>c.model),['first','second','other']);
    h.settings.dualApi.fallbacks[0].enabled=false;
    h.settings.dualApi.candidatePriority=[{channelKey:'backup',model:'last'}];
    assert.deepEqual(Array.from(h.run('dualApiAttemptPlan(settings.dualApi)'),c=>c.model),['first','second']);
});

test('safety refusal stops retry and main takeover even with earlier partial answers', async () => {
    for (const partialFirst of [false,true]) {
        const h=harness(); h.settings.dualApi.failureMode='fallback_single';
        h.mock(n=>h.response(200,n===1&&partialFirst?{text:'<stsc_self_check><item id="q1"><answer>A</answer></item></stsc_self_check>'}:{choices:[{message:{content:'I cannot fulfill this request. My safety guidelines prohibit this content.'},finish_reason:'content_filter'}]}));
        let stopped=false;h.scope.stop=()=>{stopped=true;};
        await h.run("sillyTavernSelfCheckInterceptor([],0,stop,'normal')");
        assert.equal(stopped,true);assert.equal(h.calls.length,partialFirst?2:1);
        assert.equal(h.run('pendingRun'),null);assert.equal(h.run('runtimePromptTexts.size'),0);
    }
});

test('priority and per-model attempts survive preset binding and serialization', () => {
    const h=harness();
    h.run(`normalizeSettings=realNormalizeSettings;const s=normalizeSettings();
        s.dualApi.perModelAttempts=1;s.dualApi.candidatePriority=[{channelKey:'primary',model:'second'}];
        syncPresetApiConfig(s);globalThis.restoredSettings=JSON.parse(JSON.stringify(s));`);
    h.context.extensionSettings.sillytavern_self_check=h.scope.restoredSettings;
    h.run('normalizeSettings()');
    const restored=h.context.extensionSettings.sillytavern_self_check;
    assert.equal(restored.dualApi.perModelAttempts,1);
    assert.equal(restored.dualApi.candidatePriority[0].model,'second');
    assert.equal(restored.presets.find(p=>p.id===restored.generalPresetId).apiConfig.dualApi.candidatePriority[0].model,'second');
});

test('reuse after stopped main generation makes no reviewer request and preserves original handoff', async () => {
    const h=harness();h.context.chatMetadata={};
    h.run("questions[0].handoffText='short question'");
    h.mock(()=>h.response(200,{text:h.good}));
    await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
    const original=h.run('getLatestResult().runId');
    h.run('onGenerationStopped()');
    h.settings.reuseLastSelfCheck=true;
    h.run("questions[0].text='changed preset question';questions[0].handoffText='changed handoff'");
    await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{throw Error('unexpected stop')},'continue')");
    assert.equal(h.calls.length,1);
    assert.equal(h.run('pendingRun.dualParsed.answers[0].answer'),'A');
    assert.equal(h.run('pendingRun.questions[0].handoffText'),'short question');
    assert.equal(h.run('getLatestResult().reusedFrom.runId'),original);
    assert.equal(h.run('getLatestResult().dualApiSource.attempts'),0);
    assert.equal(h.run('getLatestResult().mainGenerationStatus'),'pending');
    assert.equal(h.run('pendingRun.previousReview'),null);
    assert.equal(h.run('detailedRun.attempts.length'),0);
    assert.equal(h.run("runtimePromptTexts.has('stsc_dual_main')"),true);
    h.run('onGenerationStopped()');h.settings.reuseLastSelfCheck=false;
    await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
    assert.equal(h.calls.length,2);
});

test('reuse without a usable same-chat result stops without requesting reviewer or main fallback', async () => {
    for(const latest of [null,{chatId:'other',mode:'dual_api',answers:[{answer:'wrong chat'}]},{chatId:'chat-a',mode:'dual_api',answers:[]}]) {
        const h=harness();h.settings.reuseLastSelfCheck=true;h.context.chatMetadata={sillytavern_self_check_reviewer_latest:latest};
        let stopped=false;h.scope.stop=()=>{stopped=true;};
        h.mock(()=>{throw Error('must not call')});
        await h.run("sillyTavernSelfCheckInterceptor([],0,stop,'continue')");
        assert.equal(stopped,true);assert.equal(h.calls.length,0);assert.equal(h.run('pendingRun'),null);
    }
});

test('legacy results reconstruct original questions and incomplete reuse respects failure policy', async () => {
    for(const failureMode of ['stop','fallback_single']) {
        const h=harness();h.context.chatMetadata={};h.settings.dualApi.failureMode='stop';
        h.mock(()=>h.response(200,{text:'<stsc_self_check><item id="q1"><answer>Keep</answer></item></stsc_self_check>'}));
        await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
        h.run('delete getLatestResult().questions; pendingRun=null');
        const calls=h.calls.length;h.settings.reuseLastSelfCheck=true;h.settings.dualApi.failureMode=failureMode;
        let stopped=false;h.scope.stop=()=>{stopped=true;};
        await h.run("sillyTavernSelfCheckInterceptor([],0,stop,'continue')");
        assert.equal(h.calls.length,calls);assert.equal(stopped,failureMode==='stop');
        if(!stopped) {assert.equal(h.run('pendingRun.supplementQuestions.length'),1);assert.equal(h.run('pendingRun.dualParsed.answers[0].answer'),'Keep');}
    }
});

test('reuse confirmation waits before any request and No persists off for later generations', async () => {
    const h=harness();h.settings.reuseLastSelfCheck=true;
    let resolveChoice, prompts=0, saves=0;
    h.context.callGenericPopup=()=>{prompts++;return new Promise(resolve=>{resolveChoice=resolve;});};
    h.context.saveSettingsDebounced=()=>{saves++;};
    h.run('editDraft=structuredClone(settings)');h.mock(()=>h.response(200,{text:h.good}));
    const pending=h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'continue')");
    assert.equal(h.calls.length,0);assert.equal(h.run('pendingRun'),null);
    resolveChoice(0);await pending;
    assert.equal(h.calls.length,1);assert.equal(h.settings.reuseLastSelfCheck,false);
    assert.equal(h.run('editDraft.reuseLastSelfCheck'),false);assert.equal(saves,1);
    h.run('onGenerationStopped()');
    await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
    assert.equal(h.calls.length,2);assert.equal(prompts,1);
});

test('reuse confirmation dismissal, stop or chat switch never sends a request', async () => {
    for(const action of ['dismiss','stop','chat']) {
        const h=harness();h.settings.reuseLastSelfCheck=true;
        let resolveChoice,stopped=false;
        h.context.callGenericPopup=()=>new Promise(resolve=>{resolveChoice=resolve;});
        h.scope.stop=()=>{stopped=true;};h.mock(()=>h.response(200,{text:h.good}));
        const pending=h.run("sillyTavernSelfCheckInterceptor([],0,stop,'normal')");
        if(action==='stop')h.run('onGenerationStopped()');
        if(action==='chat')h.context.chatId='other';
        resolveChoice(action==='dismiss'?null:0);await pending;
        assert.equal(h.calls.length,0);assert.equal(stopped,true);assert.equal(h.settings.reuseLastSelfCheck,true);
    }
});

test('new token budget defaults to zero while saved explicit budgets remain intact', () => {
    const h=harness();assert.equal(h.run('DEFAULT_SETTINGS.dualApi.maxTokens'),0);
    h.run('normalizeSettings=realNormalizeSettings;normalizeSettings()');assert.equal(h.settings.dualApi.maxTokens,4096);
    delete h.settings.dualApi.maxTokens;h.run('normalizeSettings()');assert.equal(h.settings.dualApi.maxTokens,0);
});

test('references default to reviewer-only, stay in reviewer context and do not add dual questions', () => {
    const h=harness();h.run(`normalizeSettings=realNormalizeSettings;const s=normalizeSettings();
        const r=createReference('rules','restriction');r.content='PRIVATE_LIBRARY_SENTINEL';r.addToCheck=true;s.references=[r];
        getActiveReferences=realGetActiveReferences;getActiveQuestions=realGetActiveQuestions;getDualApiQuestions=realGetDualApiQuestions;
        globalThis.selectedQuestions=getDualApiQuestions(s);
        applyReferencePrompts(getActiveReferences(s));`);
    assert.equal(h.run('runtimePromptTexts.size'),0);
    assert.equal(h.run("selectedQuestions.some(q=>q.id.startsWith('ref_'))"),false);
    const messages=h.run('buildDualApiMessages([],selectedQuestions,getActiveReferences(settings),[],settings)');
    assert.ok(messages[0].content.includes('PRIVATE_LIBRARY_SENTINEL'));
    assert.ok(messages[0].content.includes('资料参考独立于自检预设'));
    assert.ok(messages[0].content.includes('置信度低'));
    assert.ok(!messages[0].content.includes('必须明确复述'));
    assert.ok(!messages.at(-1).content.includes('PRIVATE_LIBRARY_SENTINEL'));
    h.run('settings.references[0].sendToMain=true; applyReferencePrompts(getActiveReferences(settings))');
    assert.equal(h.run('runtimePromptTexts.size'),1);
    h.run("settings.mode='single'; settings.references[0].sendToMain=false");
    assert.equal(h.run("getActiveQuestions(settings).some(q=>q.id.startsWith('ref_'))"),false);
});

test('reference optional delivery flag survives export/import; legacy records default off', () => {
    const h=harness();h.run(`const r=createReference('rules');r.content='text';r.sendToMain=true;
        globalThis.referencePayload=makeReferenceExportPayload(r);globalThis.imported=validateImportedReferencePayload(JSON.parse(JSON.stringify(referencePayload))).references[0];`);
    assert.equal(h.scope.imported.sendToMain,true);
    h.run('delete referencePayload.reference.sendToMain;globalThis.oldImported=validateImportedReferencePayload(referencePayload).references[0]');
    assert.equal(h.scope.oldImported.sendToMain,false);
    h.run('referencePayload.reference.sendToMain="yes"');assert.throws(()=>h.run('validateImportedReferencePayload(referencePayload)'),/开关格式/);
});

test('reference groups reorder within group and deleting a group retains content and plan membership', () => {
    const h=harness();h.run(`settings.references=['a','b','c'].map(id=>({...createReference(id),id,content:id}));normalizeReferenceGroups(settings);normalizeReferencePlans(settings);
        const group=setReferenceGroupName('Group',null,settings);moveReferencesToGroup(['a','c'],group.id,settings);
        globalThis.groupId=group.id; const plan=createReferencePlan('Plan',['a','c'],settings);
        moveReferenceInGroup('c',-1,settings);`);
    assert.deepEqual(Array.from(h.settings.references,r=>r.id),['c','b','a']);
    h.run('deleteReferenceGroup(groupId,settings)');
    assert.equal(h.settings.references.length,3);assert.ok(h.settings.references.every(r=>r.groupId===''));
    assert.equal(h.settings.referencePlans[0].entries.length,2);
    assert.throws(()=>h.run("setReferenceGroupName('默认分组',null,settings)"),/重名|同名|已存在/);
});

test('reference plans honor character override, default, entry ordering and empty plan isolation', () => {
    const h=harness();h.context.characters=[{name:'Alice',avatar:'alice.png'}];h.context.characterId=0;
    h.run(`settings.references=['a','b'].map(id=>({...createReference(id),id,content:id,enabled:false}));normalizeReferencePlans(settings);
        globalThis.defaultPlan=createReferencePlan('Default',['a'],settings);settings.defaultReferencePlanId=defaultPlan.id;
        globalThis.boundPlan=createReferencePlan('Bound',['b','a'],settings);bindReferencePlan(boundPlan.id,settings);`);
    assert.deepEqual(Array.from(h.run('realGetActiveReferences(settings)'),r=>r.id),['b','a']);
    h.context.groupId='group';assert.deepEqual(Array.from(h.run('realGetActiveReferences(settings)'),r=>r.id),['a']);
    delete h.context.groupId;h.run('boundPlan.entries=[]');assert.equal(h.run('realGetActiveReferences(settings).length'),0);
    h.run('deleteReferencePlan(boundPlan.id,settings)');assert.deepEqual(Array.from(h.run('realGetActiveReferences(settings)'),r=>r.id),['a']);
});

test('persona context expands active identity macros and honors explicit do-not-send', () => {
    const h=harness();h.context.name1='UserName';h.context.powerUserSettings={persona_description:'Hello {{user}}'};
    h.context.substituteParams=text=>text.replace('{{user}}','UserName');
    assert.ok(h.run('getDualApiUserContext()').includes('Hello UserName'));
    h.context.powerUserSettings.persona_description_position=9;
    assert.ok(!h.run('getDualApiUserContext()').includes('Hello'));
    h.context.powerUserSettings={persona_description:''};assert.ok(!h.run('getDualApiUserContext()').includes('Hello'));
    const replay=h.run('buildDualApiMessages([],questions,[],[],settings,{replay:true})');
    assert.ok(replay[0].content.includes('身份信息以真实主请求快照为准'));
});

test('world and preset source import select actual content without inheriting activation or modifying originals', () => {
    const h=harness();const book={entries:{a:{content:'alpha',comment:'one',disable:true},b:{content:' ',comment:'empty'},c:{content:'charlie',key:['key']}}};
    h.scope.book=book;const original=JSON.stringify(book);
    const entries=h.run('readWorldReferenceEntries(book)');assert.equal(entries.length,2);assert.equal(entries[0].disabled,true);assert.equal(entries[1].name,'key');assert.equal(JSON.stringify(book),original);
    h.context.chatCompletionSettings={prompts:[{identifier:'a',content:'preset text',name:'A'},{marker:true,content:'marker'}],prompt_order:[{character_id:100001,order:[{identifier:'a',enabled:false}]}]};
    const preset=h.run('readCurrentPresetReferenceEntries(ctx())');assert.equal(preset.entries.length,1);assert.equal(preset.entries[0].disabled,true);
    h.run(`editDraft=structuredClone(DEFAULT_SETTINGS);referenceSourceDialogState={entries:readWorldReferenceEntries(book),selected:new Set([0,1])};closeDialog=()=>{};renderReferencesTab=()=>{};markDirty=()=>{};confirmReferenceSourceImport();`);
    assert.equal(h.run('editDraft.references.length'),2);
    assert.equal(h.run('editDraft.references.every(r=>!r.enabled&&!r.addToCheck&&!r.sendToMain)'),true);
});

test('question sources are omitted from reviewer XML but preserved in UI records; compact adjudication retains priorities', () => {
    const h=harness();h.run("questions[0].source='PRIVATE_PRESET_NAME'");
    assert.ok(!h.run('buildQuestionXml(questions)').includes('PRIVATE_PRESET_NAME'));
    assert.ok(!h.run('buildQuestionXml(questions)').includes('<source>'));
    assert.equal(h.run('parseModelOutput('+JSON.stringify(h.good)+',questions).answers[0].source'),'PRIVATE_PRESET_NAME');
    const prompt=h.run('buildDualApiAdjudicationPrompt()');
    assert.ok(prompt.length<1400);for(const text of ['不是MUST','严重扭曲','mechanism_core','interpretation_layer','hard canon','模型惯用方案','不得借裁决整体降低'])assert.ok(prompt.includes(text));
});

test('self-check extraction preserves final markdown code fence and separate body code blocks', () => {
    const h=harness();const text=h.good+'\n正文\n```js\nconsole.log(1)\n```';h.scope.wire=text;
    assert.ok(h.run('parseModelOutput(wire,questions).body').endsWith('```'));
    for(const wire of ['```xml\n'+h.good+'\n```','````xml\n'+h.good+'\n```js\nbody\n```\n````']) {
        h.scope.wire=wire;assert.ok(h.run('normalizeModelXmlText(wire).source').startsWith('<stsc_self_check>'));
    }
    h.scope.wire='```js\n'+h.good+'\n```';assert.equal(h.run('normalizeModelXmlText(wire).source'),h.scope.wire);
});

test('live dual request uses reference as reviewer context while main injection only receives result', async () => {
    const h=harness();h.context.chatMetadata={};
    h.run(`normalizeSettings=realNormalizeSettings;const config=normalizeSettings();
        config.references=[{...createReference('private constraints','restriction'),content:'REVIEWER_ONLY_RAW_RULE',addToCheck:true}];
        getActiveReferences=realGetActiveReferences;`);
    h.mock(()=>h.response(200,{text:h.good}));
    await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
    assert.equal(h.calls.length,1);assert.ok(h.calls[0].messages[0].content.includes('REVIEWER_ONLY_RAW_RULE'));
    assert.equal(h.run("runtimePromptTexts.has('stsc_ref_'+settings.references[0].id)"),false);
    assert.ok(!h.run("[...runtimePromptTexts.values()].join('\\n')").includes('REVIEWER_ONLY_RAW_RULE'));
});

test('library groups, plans, bindings and explicit body flag persist through settings serialization', () => {
    const h=harness();h.run(`normalizeSettings=realNormalizeSettings;const persisted=normalizeSettings();
        const ref={...createReference('Persisted'),content:'rules',sendToMain:true};persisted.references=[ref];
        const group=setReferenceGroupName('G',null,persisted);moveReferencesToGroup([ref.id],group.id,persisted);
        const plan=createReferencePlan('P',[ref.id],persisted);persisted.defaultReferencePlanId=plan.id;
        globalThis.persistedCopy=JSON.parse(JSON.stringify(persisted));`);
    h.context.extensionSettings.sillytavern_self_check=h.scope.persistedCopy;h.run('normalizeSettings()');
    const restored=h.context.extensionSettings.sillytavern_self_check;
    assert.equal(restored.referenceGroups[0].name,'G');assert.equal(restored.references[0].sendToMain,true);
    assert.equal(restored.defaultReferencePlanId,restored.referencePlans[0].id);
    assert.equal(restored.referencePlans[0].entries[0].referenceId,restored.references[0].id);
});

test('reference management dialogs render plans, grouping and world import with populated data', async () => {
    const h=harness();const dialogs=[];
    const chain=new Proxy({}, {get:(_,key)=>key==='length'?0:()=>chain});h.scope.$=()=>chain;
    h.scope.document={getElementById:()=>null,querySelector:()=>null,querySelectorAll:()=>[]};
    h.context.characters=[{name:'Alice',avatar:'alice.png'}];h.context.characterId=0;
    h.context.getWorldInfoNames=()=>['Book'];h.context.loadWorldInfo=async()=>({entries:{1:{content:'Rule',comment:'Entry'}}});
    h.scope.captureDialog=(...args)=>dialogs.push(args);
    h.run(`openDialog=captureDialog;settings.references=[{...createReference('Rules'),content:'Rules text'}];normalizeReferenceGroups(settings);normalizeReferencePlans(settings);
        renderReferencePlansDialog();openReferencePlanPicker();
        createReferencePlan('Plan',[settings.references[0].id],settings);renderReferencePlansDialog();
        openReferenceGroupDialog('new');openReferenceGroupDialog('move','');
        openReferenceSourceDialog('world');`);
    await h.run("selectReferenceSourceBook('0')");
    assert.ok(dialogs.some(d=>d[1].includes('data-plan-action="bind"')));
    assert.ok(dialogs.some(d=>d[1].includes('stsc_reference_group_name')));
    assert.ok(dialogs.some(d=>d[1].includes('data-reference-source-entry="0"')));
});

test('shared channel catalog unions discovery without changing preset candidates or parameters', () => {
 const h=harness(); h.run(`settings.presets=[{id:'a',kind:'general',apiConfig:capturePresetApiConfig(settings)},{id:'b',kind:'general',apiConfig:{mode:'dual_api',dualApi:{...structuredClone(settings.dualApi),endpoint:'https://other.test/v1',models:['other'],model:'other',maxTokens:20000}}}];settings.generalPresetId='a';settings.apiConfigPresetId='a';syncPresetApiConfig(settings);`);
 assert.equal(h.settings.dualApi.fallbacks.length,1);assert.equal(h.settings.dualApi.fallbacks[0].enabled,false);assert.equal(h.settings.dualApi.fallbacks[0].models.length,0);assert.deepEqual(Array.from(h.settings.dualApi.fallbacks[0].availableModels),['other']);
 assert.deepEqual(Array.from(h.settings.dualApi.models),['first','second','third']);assert.equal(h.settings.presets[1].apiConfig.dualApi.maxTokens,20000);
 h.run(`settings.presets[1].apiConfig.dualApi.fallbacks[0].models=['new-model'];syncPresetApiConfig(settings)`);assert.ok(h.settings.dualApi.availableModels.includes('new-model'));assert.ok(!h.settings.dualApi.models.includes('new-model'));
 const before=JSON.stringify(h.settings);h.run('syncPresetApiConfig(settings)');assert.equal(JSON.stringify(h.settings),before);
 h.run(`settings.dualApi.fallbacks.push({...structuredClone(settings.dualApi.fallbacks[0]),id:'different-key',apiKey:'other-key'});syncPresetApiConfig(settings)`);assert.equal(h.settings.apiChannelCatalog.length,3);
});

test('automatic reuse handles continuation, new turns, changed questions and force fresh', async () => {
 const h=harness();h.context.chatMetadata={};h.mock(()=>h.response(200,{text:h.good}));
 await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");h.run('onGenerationStopped()');
 h.context.chat.push({is_user:false,mes:'partial story'});
 await h.run("sillyTavernSelfCheckInterceptor([{role:'system',content:'different retrieved memory'}],0,()=>{},'continue')");assert.equal(h.calls.length,1);h.run('onGenerationStopped()');
 h.run('forceNextSelfCheck=true');await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'continue')");assert.equal(h.calls.length,2);h.run('onGenerationStopped()');
 h.run("questions[0].text='new question'");await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'continue')");assert.equal(h.calls.length,3);h.run('onGenerationStopped()');
 h.context.chat.push({is_user:true,mes:'request'});await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");assert.equal(h.calls.length,4);
});
test('priority drag validates a permutation and preserves channel/model pairs',()=>{const h=harness();h.run("settings.dualApi.candidatePriority=[{channelKey:'primary',model:'one'},{channelKey:'other',model:'two'}]");assert.equal(h.run('applyCandidatePriorityOrder(settings.dualApi,[1,0])'),true);assert.equal(h.settings.dualApi.candidatePriority[0].channelKey,'other');assert.equal(h.run('applyCandidatePriorityOrder(settings.dualApi,[0,0])'),false);});

test('live and replay end with one plain marker per question and only required evidence',()=>{
    const h=harness();
    for (const replay of [false,true]) {
        const messages=h.run('buildDualApiMessages([], [...questions,...questions,questions[0]], [], [], settings, {replay:'+replay+'})');
        const prompt=messages.at(-1).content;
        assert.ok(prompt.endsWith('【Q1】\n【Q2】\n【E2】\n【Q3】\n【Q4】\n【E4】\n【Q5】\n【END】'));
        assert.doesNotMatch(prompt,/<item |<question |<stsc_self_check>/);
    }
});

test('plain answers keep multiline sections, isolate evidence and preserve review XML',async()=>{
    const h=harness();
    const raw='<stsc_previous_review><status>ok</status></stsc_previous_review>\n【Q1】\nfirst\n【Q2】\n[STYLE] line one\n\n[REVIEW] see q1\n【E2】\nPRIVATE_EVIDENCE\n【END】';
    h.mock(()=>h.response(200,{text:raw}));
    await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
    assert.equal(h.calls.length,1);
    assert.equal(h.run('pendingRun.previousReview.status'),'ok');
    assert.equal(h.run('pendingRun.dualParsed.answers[1].evidence'),'PRIVATE_EVIDENCE');
    const main=h.run("runtimePromptTexts.get('stsc_dual_main')");
    assert.ok(main.includes('[STYLE] line one\n\n[REVIEW] see q1'));
    assert.ok(!main.includes('PRIVATE_EVIDENCE'));
    h.scope.raw=raw;
    assert.equal(h.run('parseModelOutput(raw,questions).status'),'missing');
});

test('plain reviewer does not shift answers or accept duplicate or truncated fields',()=>{
    const h=harness();
    for (const [text,missing] of [
        ['【Q2】 B\n【E2】 E\n【END】','stable-a'],
        ['【Q1】 A\n【Q2】 B\n【END】','stable-b'],
        ['【Q1】 A\n【Q2】 B\n【E2】 E','stable-b'],
        ['【Q1】 A\n【Q1】 X\n【Q2】 B\n【E2】 E\n【END】','stable-a'],
    ]) {
        h.scope.responseText=text;
        assert.deepEqual(Array.from(h.run('dualParsedMissingRequirements(parseReviewerOutput(responseText,questions),questions)'),q=>q.id),[missing]);
    }
});

test('unstructured review waits for consent before retry, handoff or cancellation',async()=>{
    for (const choice of [1,0,null,2,'switch','stop']) {
        const h=harness(); h.context.chatMetadata={};h.settings.dualApi.failureMode='stop';
        h.run("questions[1].handoffText='ONLY_FOR_EXISTING_MATERIAL'");
        const raw='[已有] 原文内容'.repeat(15)+'<img src=x>';
        h.mock(n=>h.response(200,{text:n===1?'<stsc_self_check>'+raw+'</stsc_self_check>':h.good}));
        let resolve, preview, stopped=false;
        h.context.callGenericPopup=html=>{preview=html;return new Promise(r=>{resolve=r})};
        h.scope.abortRun=()=>{stopped=true};
        const pending=h.run("sillyTavernSelfCheckInterceptor([],0,abortRun,'normal')");
        await new Promise(r=>setImmediate(r));
        assert.equal(h.calls.length,1);
        assert.match(preview,/&lt;img src=x&gt;/);
        assert.equal(h.run("runtimePromptTexts.has('stsc_dual_main')"),false);
        if(choice==='switch')h.context.chatId='other';
        if(choice==='stop')h.run('onGenerationStopped()');
        resolve(typeof choice==='string'?1:choice);
        await pending;
        assert.equal(h.calls.length,choice===2?2:1);
        assert.equal(stopped,choice!==1&&choice!==2);
        if(choice===1){
            const prompt=h.run("runtimePromptTexts.get('stsc_dual_main')");
            assert.ok(prompt.includes('Q2：ONLY_FOR_EXISTING_MATERIAL'));
            assert.ok(prompt.includes('【自检原文】\n'+raw));
            assert.ok(!prompt.includes('first question'));
            assert.equal(h.run("runtimePromptTexts.has('stsc_supplement')"),false);
            assert.equal(h.run('getLatestResult().status'),'manual_raw');
            assert.equal(h.run('getLatestResult().answeredCount'),0);
        } else if(choice===2) assert.equal(h.run('getLatestResult().status'),'dual_ok');
        else assert.equal(h.run('pendingRun'),null);
    }
});

function bookFixture(h) {
    const snapshot = {version:1, enabled:true, chatId:'chat-a', generationId:1, updatedAt:123,
        history:'HISTORY_TOKEN', state:'STATE_TOKEN', anchors:'ANCHORS_TOKEN',
        recall:'RECALL_TOKEN', recallReady:true, timePrompt:'TIME_TOKEN'};
    h.scope.BaiBaiBook = {getInjectionSnapshot:()=>({...snapshot})};
    h.context.chatMetadata = {};
    h.mock(()=>h.response(200,{text:h.good}));
    return snapshot;
}

test('book snapshot selections are independent, reviewer-only and skip unavailable recall',async()=>{
    for (const key of ['history','state','anchors','recall']) {
        const h=harness(), snapshot=bookFixture(h);
        h.settings.bookMemory={[key]:true};
        await h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'normal')");
        const sent=JSON.stringify(h.calls[0].messages);
        for (const field of ['history','state','anchors','recall','timePrompt']) {
            assert.equal(sent.includes(snapshot[field]),field===key);
        }
        assert.ok(!h.run("runtimePromptTexts.get('stsc_dual_main')").includes(snapshot[key]));
        assert.equal(h.calls.length,1);
    }
    const h=harness(), snapshot=bookFixture(h);
    h.settings.bookMemory={history:true,recall:true};
    snapshot.recallReady=false;
    assert.deepEqual(Array.from(h.run('readBookMemory(settings).sections')),['history']);
    await h.call({replay:true});
    assert.ok(!JSON.stringify(h.calls[0]).includes('HISTORY_TOKEN'));
});

test('book memory defaults off and skips invalid or unavailable snapshots',()=>{
    const h=harness(), snapshot=bookFixture(h);
    h.run('normalizeSettings=realNormalizeSettings;normalizeSettings()');
    assert.equal(h.run('readBookMemory(settings)'),null);
    h.settings.bookMemory.history=true;
    assert.equal(h.run("readBookMemory(settings,'impersonate')"),null);
    for(const patch of [{chatId:'other'},{generationId:null},{enabled:false},{version:2},{updatedAt:0}]) {
        h.scope.BaiBaiBook.getInjectionSnapshot=()=>({...snapshot,...patch});
        assert.equal(h.run('readBookMemory(settings)'),null);
    }
    h.scope.BaiBaiBook.getInjectionSnapshot=()=>{throw Error('unavailable')};
    assert.equal(h.run('readBookMemory(settings)'),null);
    delete h.scope.BaiBaiBook;
    assert.equal(h.run('readBookMemory(settings)'),null);
});

test('book text changes preserve continuation reuse, changing selection starts a new check',async()=>{
    const h=harness(), snapshot=bookFixture(h);
    h.settings.bookMemory={history:true};
    const generate=()=>h.run("sillyTavernSelfCheckInterceptor([],0,()=>{},'continue')");
    await generate(); h.run('onGenerationStopped()');
    snapshot.history='NEW_HISTORY'; snapshot.generationId++;
    await generate(); assert.equal(h.calls.length,1); h.run('onGenerationStopped()');
    h.settings.bookMemory.state=true;
    await generate(); assert.equal(h.calls.length,2);
    assert.ok(JSON.stringify(h.calls[1]).includes('NEW_HISTORY'));
});

test('book generation changed during a failed request prevents stale retry',async()=>{
    const h=harness(), snapshot=bookFixture(h);
    h.settings.bookMemory={history:true};
    h.mock(()=>{snapshot.generationId++;return h.response(503,{error:'down'})});
    let stopped=false;h.scope.stop=()=>{stopped=true};
    await h.run("sillyTavernSelfCheckInterceptor([],0,stop,'normal')");
    assert.equal(h.calls.length,1);assert.equal(stopped,true);
});

test('manual handoff follows request numbering without inferring matches or filling blank notes', () => {
    const h = harness();
    h.scope.batch = [
        {handoffText:' first note '}, {text:'【不要回退标题】详细内容',handoffText:'  '},
        {handoffText:'third note'}, {enabled:false,handoffText:'disabled note'}, {text:'missing note'}
    ];
    for (const transform of [true,false]) {
        h.settings.dualApi.transformFormat = transform;
        const make = list => h.run("buildDualApiHandoffInjection("+list+",{status:'manual_raw',rawCheck:'merged material'},settings)");
        const prompt = make('batch');
        assert.ok(prompt.startsWith(h.run('buildDualApiAdjudicationPrompt()')));
        assert.ok(prompt.includes('Q1：first note\nQ3：third note'));
        assert.doesNotMatch(prompt,/不要回退标题|详细内容|disabled note|missing note/);
        assert.ok(prompt.endsWith('【自检原文】\nmerged material'));
        assert.ok(!make('batch.slice(3)').includes('【自检交接说明】'));
    }
});
