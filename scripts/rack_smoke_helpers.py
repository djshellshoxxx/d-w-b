"""Shared browser locators for the Rack faceplate and modal Studio."""
import re

from playwright.sync_api import expect


BRIDGE_UNIT = '.dwb-unit[data-device="bridge"]'
SLOW = 15000


def bridge_key(page, action):
    return page.locator(f'{BRIDGE_UNIT} .dwb-btn[data-action="{action}"]')


def bridge_lamp(page, action):
    return page.locator(f'{BRIDGE_UNIT} .dwb-cell:has(> .dwb-btn[data-action="{action}"]) > .dwb-led')


def open_rack(page, origin, path='/bridge/', session=None, owner=True):
    page.goto(origin + path + (f'?session={session}' if session else ''), wait_until='domcontentloaded')
    page.evaluate('window.__dawRack.ready')
    if owner:
        expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)


def open_studio(page):
    dialog = page.locator('dialog#studio')
    if not dialog.evaluate('element => element.open'):
        page.locator('#studio-open').click()
    expect(dialog).to_be_visible(timeout=SLOW)


def close_studio(page):
    dialog = page.locator('dialog#studio')
    if dialog.evaluate('element => element.open'):
        page.locator('#studio-close').click()
    expect(dialog).to_be_hidden()


def expect_notice(page, text, timeout=SLOW):
    expect(page.locator('.dwb-tray')).to_be_visible(timeout=timeout)
    messages = page.locator('.dwb-tray__list li').filter(has_text=re.compile(re.escape(text)))
    expect(messages.first).to_be_attached(timeout=timeout)


def studio_history(page, action):
    """Use the Rack history button, then reopen Studio to inspect project fields."""
    close_studio(page)
    page.locator(f'#rack-{action}').click()
    open_studio(page)
