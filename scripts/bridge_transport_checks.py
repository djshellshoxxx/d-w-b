"""Native cross-tab transport acceptance; no physical audio-device claim."""


def check_bridge_urgent_transport(browser, origin):
    context = browser.new_context()
    owner = context.new_page()
    first = context.new_page()
    second = context.new_page()
    try:
        for page in (owner, first, second):
            # The application root redirects to Bridge. A stable, inert same-origin
            # document avoids navigation racing module imports or claiming an unrelated session.
            response = page.goto(origin + '/tests/transport-runner.html', wait_until='load')
            assert response is not None and response.ok, 'Transport fixture document failed to load'
            assert page.url == origin + '/tests/transport-runner.html', page.url
        session = owner.evaluate("""async () => {
            const {BridgeController} = await import('/src/core/bridge-controller.js');
            const session = 'urgent-' + crypto.randomUUID();
            const bridge = new BridgeController(session);
            globalThis.transportFixture = {bridge};
            // Use the actual controller initialization path, not claim() alone:
            // a fresh recovery scope has no saved project to load into the engine.
            await bridge.init();
            if (!bridge.writable || !bridge.host?.active || !bridge.engine.project)
                throw new Error('Native Bridge initialization or ownership failed');
            const button = document.createElement('button');
            button.id = 'test-enable-bridge-audio';
            button.textContent = 'Enable test audio';
            button.addEventListener('click', () => {
                transportFixture.start = bridge.play().then(() => ({ok:true}),
                    error => ({ok:false,error:error.message}));
            });
            document.body.prepend(button);
            return session;
        }""")
        for page in (first, second):
            page.evaluate("""async session => {
                const {SessionClient} = await import('/src/core/session.js');
                const client = new SessionClient('mixer', session);
                globalThis.transportFixture = {client};
                await client.connect();
            }""", session)
        owner.wait_for_function("""() => [...transportFixture.bridge.host.peers.values()]
            .filter(peer => peer.state === 'connected').length === 2""")
        owner.bring_to_front()
        owner.locator('#test-enable-bridge-audio').click()
        started = owner.evaluate('() => transportFixture.start')
        assert started['ok'], started
        assert owner.evaluate("""() => transportFixture.bridge.getStats().playing &&
            transportFixture.bridge.getStats().state === 'running'""")
        initial = owner.evaluate("""() => {
            const {bridge} = transportFixture;
            bridge.host.queue = new Promise(resolve => {transportFixture.release = resolve;});
            return {revision:bridge.revision, generation:bridge.host.transportGeneration};
        }""")
        first.evaluate("""() => {
            const {client} = transportFixture;
            transportFixture.pending = client.request('play').then(() => ({ok:true}),
                error => ({ok:false,error:error.message}));
        }""")
        owner.wait_for_function('() => transportFixture.bridge.host.inFlight.size === 1', timeout=3000)
        # The ordinary queue is still unresolved. This exercises actual native
        # BroadcastChannel, Web Locks and engine stop, not a synthetic action.
        second.evaluate("() => transportFixture.client.request('stop')")
        stopped = owner.evaluate("""() => {
            const {bridge} = transportFixture;
            return {playing:bridge.getStats().playing, revision:bridge.revision,
                generation:bridge.host.transportGeneration, pending:bridge.host.inFlight.size};
        }""")
        assert stopped == {'playing':False, 'revision':initial['revision'],
                           'generation':initial['generation']+1, 'pending':1}, stopped
        owner.evaluate('() => {transportFixture.release();}')
        rejected = first.evaluate('() => transportFixture.pending')
        assert not rejected['ok'] and 'superseded' in rejected['error'].lower(), rejected
        assert not owner.evaluate('() => transportFixture.bridge.getStats().playing')
        first.evaluate("() => transportFixture.client.request('play')")
        assert owner.evaluate('() => transportFixture.bridge.getStats().playing')
        second.evaluate("() => transportFixture.client.request('panic')")
        assert owner.evaluate("""() => !transportFixture.bridge.getStats().playing &&
            transportFixture.bridge.host.inFlight.size === 0""")
        assert owner.evaluate('() => transportFixture.bridge.revision') == initial['revision']
        print('Native cross-tab urgent transport and stale-play fencing: passed', flush=True)
    finally:
        try:
            owner.evaluate("""async () => {
                const fixture = globalThis.transportFixture;
                if (!fixture?.bridge) return;
                fixture.release?.();
                fixture.bridge.close();
                await fixture.bridge._recoveryClose;
            }""")
        finally:
            context.close()
