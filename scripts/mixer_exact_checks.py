"""Native exact Mixer controls; no physical audio or touch claim."""
import json
from playwright.sync_api import expect

def check_exact_mixer(browser, origin):
    context = browser.new_context(viewport={'width':1280,'height':900})
    try:
        page=context.new_page()
        errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
        page.goto(origin + '/mixer/?session=exact-control-native')
        expect(page.locator('#connection-state')).to_have_text('Standalone',timeout=20000)
        expect(page.locator('#keys-gain-exact')).to_have_value('70')
        page.locator('#keys-gain-exact').fill('32');page.locator('#keys-gain-exact').press('Enter')
        expect(page.locator('#revision')).to_have_text('1');expect(page.locator('#keys-gain-exact')).to_have_value('32')
        page.locator('#keys-pan-exact').fill('-37');page.locator('#keys-pan-exact').press('Tab')
        expect(page.locator('#revision')).to_have_text('2');expect(page.locator('#keys-pan-exact')).to_have_value('-37')
        # Exact entry uses the same whole-percent resolution as the native range.
        expect(page.locator('#keys-pan-value')).to_have_text('37% L')
        page.locator('#keys-gain-exact').fill('101');page.locator('#keys-gain-exact').press('Enter')
        expect(page.locator('#feedback')).to_contain_text('Enter a whole percent');expect(page.locator('#revision')).to_have_text('2')
        page.locator('#keys-pan-exact').fill('70');page.locator('#keys-pan-exact').press('Escape')
        expect(page.locator('#keys-pan-exact')).to_have_value('-37');expect(page.locator('#revision')).to_have_text('2')
        page.locator('#keys-gain-exact').fill('32.125');page.locator('#keys-gain-exact').press('Enter')
        expect(page.locator('#feedback')).to_contain_text('whole percent');expect(page.locator('#revision')).to_have_text('2')
        expect(page.locator('#keys-gain')).to_have_value('0.32')
        with page.expect_download() as download:
            page.locator('#save-project').click()
        saved = json.loads(download.value.path().read_text())
        keys = next(track for track in saved['tracks'] if track['id'] == 'keys')
        assert keys['gain'] == .32 and keys['pan'] == -.37, keys
        keys['name'] = 'Renamed keys'
        keys['gain'] = .55
        page.locator('#project-file').set_input_files({'name':'exact.daewaeb.json', 'mimeType':'application/json', 'buffer':json.dumps(saved).encode()})
        expect(page.locator('#keys-gain-exact')).to_have_value('55')
        expect(page.locator('#keys-pan-exact')).to_have_value('-37')
        expect(page.locator('#keys-gain-exact')).to_have_attribute('aria-label', 'Renamed keys gain percent')
        page.locator('#keys-gain-reset').click();expect(page.locator('#keys-gain-exact')).to_have_value('70')
        page.locator('#keys-pan-reset').click();expect(page.locator('#keys-pan-exact')).to_have_value('0')
        for width in [320,390,768,1280]:
          page.set_viewport_size({'width':width,'height':900})
          for layout in ['vertical','horizontal']:
            page.locator('#layout-'+layout).click()
            for name in ['master-gain','keys-gain','keys-pan','drums-gain','drums-pan']:
              box=page.locator('#'+name+'-exact').bounding_box()
              assert box and box['width']>=44 and box['height']>=44,(width,layout,name,box)
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth+1'),(width,layout,'horizontal overflow')
        print('PASS native exact values, signed pan, input rejection, Escape, reset, 4 viewport widths × 2 layouts; errors:',errors)
        assert not errors
    finally:
        context.close()
