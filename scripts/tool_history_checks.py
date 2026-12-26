"""Native scoped project history, including editable-control and held-key refusal."""
from playwright.sync_api import expect

def check_tool_history(browser, origin):
    context = browser.new_context(viewport={'width':1280,'height':900})
    try:
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(origin + '/mixer/?session=tool-history-native')
        expect(page.locator('#connection-state')).to_have_text('Standalone',timeout=20000)
        expect(page.locator('#mixer-undo')).to_be_disabled()
        page.locator('#master-gain-exact').fill('40')
        page.locator('#master-gain-exact').press('Enter')
        expect(page.locator('#mixer-undo')).to_have_text('Undo master gain')
        page.locator('#mixer-undo').click()
        expect(page.locator('#master-gain-exact')).to_have_value('70')
        expect(page.locator('#mixer-redo')).to_have_text('Redo master gain')
        page.keyboard.press('Control+Shift+z')
        expect(page.locator('#master-gain-exact')).to_have_value('40')
        page.keyboard.press('Control+z')
        expect(page.locator('#master-gain-exact')).to_have_value('70')
        page.locator('#mixer-redo').click()
        expect(page.locator('#master-gain-exact')).to_have_value('40')
        # Input undo belongs to that input, never to project history.
        revision = page.locator('#revision').inner_text()
        page.locator('#master-gain-exact').fill('55')
        page.locator('#master-gain-exact').press('Control+z')
        expect(page.locator('#revision')).to_have_text(revision)
        page.locator('#master-gain-exact').press('Escape')
        expect(page.locator('#master-gain-exact')).to_have_value('40')
        page.locator('#play').focus()
        page.keyboard.press('Control+z')
        expect(page.locator('#master-gain-exact')).to_have_value('70')
        page.keyboard.press('Control+Shift+z')
        expect(page.locator('#master-gain-exact')).to_have_value('40')
        page.keyboard.press('Control+z')
        expect(page.locator('#master-gain-exact')).to_have_value('70')
        page.keyboard.press('Control+y')
        expect(page.locator('#master-gain-exact')).to_have_value('40')
        revision = page.locator('#revision').inner_text()
        page.locator('#play').evaluate('''button => {
          for (let n=0;n<100;n++) button.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,repeat:true,bubbles:true,cancelable:true}));
          button.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,isComposing:true,bubbles:true,cancelable:true}));
        }''')
        expect(page.locator('#revision')).to_have_text(revision)
        page.evaluate('''() => {
          const dialog=document.createElement('dialog');
          dialog.id='history-scope-dialog';
          dialog.innerHTML='<button id="history-dialog-action">Dialog action</button>';
          document.getElementById('tool-app').append(dialog);
          dialog.showModal();
        }''')
        page.locator('#history-dialog-action').focus()
        page.keyboard.press('Control+z')
        expect(page.locator('#revision')).to_have_text(revision)
        page.locator('#history-scope-dialog').evaluate('dialog => dialog.close()')
        # Focus outside this workspace does not address its project history.
        page.locator('.brand').focus()
        page.keyboard.press('Control+z')
        # The brand is within the app, so it still belongs to this workspace.
        expect(page.locator('#master-gain-exact')).to_have_value('70')
        page.evaluate('document.activeElement.blur()')
        revision = page.locator('#revision').inner_text()
        page.keyboard.press('Control+z')
        expect(page.locator('#revision')).to_have_text(revision)
        piano = context.new_page()
        piano.on('pageerror', lambda error: errors.append(str(error)))
        piano.goto(origin + '/piano-roll/?session=tool-history-piano')
        expect(piano.locator('#connection-state')).to_have_text('Standalone',timeout=20000)
        cell = piano.locator('.note-cell').first
        original = cell.get_attribute('aria-selected')
        cell.click()
        expect(piano.locator('#piano-undo')).to_have_text('Undo notes')
        cell.focus()
        piano.keyboard.press('Control+z')
        expect(cell).to_have_attribute('aria-selected',original)
        expect(piano.locator('#piano-redo')).to_have_text('Redo notes')
        piano.keyboard.press('Meta+Shift+z')
        expect(cell).not_to_have_attribute('aria-selected',original)
        piano.locator('#piano-undo').click()
        expect(cell).to_have_attribute('aria-selected',original)
        piano.keyboard.press('Meta+Shift+z')
        expect(cell).not_to_have_attribute('aria-selected',original)
        assert not errors, errors
        print('Tool history: Mixer/Piano visible labels, actual undo/redo, scoped Control/Command shortcuts, editable focus, repeat/IME refusal passed',flush=True)
    finally:
        context.close()
