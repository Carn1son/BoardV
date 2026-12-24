"""Run with Python Playwright and Chromium after node tests/board.js."""
import os
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
board = subprocess.check_output(['node', '-e', "console.log(require('./tests/board'))"], cwd=root)

def upload(page, name):
    page.locator('#file').set_input_files(dict(name=name, mimeType='text/plain', buffer=board))

def drag(page, index, x, y, expected):
    box = page.locator('.project button:first-child').nth(index).bounding_box()
    page.mouse.move(box['x']+10, box['y']+10)
    page.mouse.down()
    page.mouse.move(x, y, steps=6)
    hint = page.locator('#dockHint').bounding_box()
    assert hint and tuple(hint.values()) == expected, hint
    page.mouse.up()
    expect(page.locator('#dockHint')).to_be_hidden()

def resize_split(page, dx, dy):
    divider = page.locator('#divider')
    r = divider.bounding_box()
    x, y = r['x'] + r['width']/2, r['y'] + r['height']/2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x+dx, y+dy, steps=8)
    page.mouse.up()
    moved = divider.bounding_box()
    assert abs(moved['x']-r['x']-dx)<2 and abs(moved['y']-r['y']-dy)<2, (r,moved)
    divider.dblclick()
    expect(divider).to_have_attribute('aria-valuenow','50')

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROMIUM'))
    page = browser.new_page(viewport={'width':1400,'height':850}, locale='ru-RU')
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.route('https://fonts.**', lambda route: route.abort())
    page.goto((root / 'www/index.html').as_uri())
    expect(page.locator('#open.primary')).to_be_visible()
    upload(page, 'A.pcb')
    expect(page.locator('#open.add')).to_have_text('Добавить файл')
    expect(page.locator('#list')).to_contain_text('c129b')
    page.wait_for_timeout(150)
    stage = page.locator('#cv').bounding_box()
    right = stage['x'] + stage['width']
    y = stage['y'] + stage['height']/2
    page.mouse.move(stage['x'] + .82*stage['width'], y)
    page.mouse.down()
    page.mouse.move(right-30, y, steps=5)
    page.mouse.up()
    page.mouse.move(right-29,y)
    expect(page.locator('#tip')).to_be_visible()
    assert page.evaluate("""() => {
      const r = document.querySelector('#splitR').getBoundingClientRect();
      const t = document.querySelector('#tip'), box = t.getBoundingClientRect();
      t.style.pointerEvents = 'auto';
      const above = t.contains(document.elementFromPoint(r.x+2, box.y+8));
      t.style.pointerEvents = '';
      return above;
    }""")
    page.locator('#q').fill('129')
    upload(page, 'B.pcb')
    expect(page.frame_locator('iframe').locator('#list')).to_contain_text('C129A')
    drag(page,0,35,420,(0,38,700,812))
    child = page.frame_locator('iframe')
    for key in ('#open','#uiBtn','#setBtn'):
        expect(page.locator('#projects '+key)).to_be_visible()
        expect(child.locator(key)).to_be_hidden()
    for pane in (page,child):
        pane.locator('#inspect').click()
        pane.locator('#bomToggle').click()
        for selector in ('.side','#stage','.rpanel'):
            expect(pane.locator(selector)).to_be_visible()
        pane.locator('#inspect').click()
        expect(pane.locator('.rpanel')).to_be_visible()
        pane.locator('#inspect').click()
        expect(pane.locator('.rpanel')).to_be_visible()
    resize_split(page,-230,0)
    page.locator('#uiBtn').click()
    theme = page.locator('html').get_attribute('data-ui')
    expect(child.locator('html')).to_have_attribute('data-ui',theme)
    page.locator('#setBtn').click()
    expect(page.locator('#paneSet')).to_be_visible()
    page.locator('#setBody [data-color="board"]').evaluate('''el => {
        el.value='#123456'; el.dispatchEvent(new Event('input',{bubbles:true}));
    }''')
    for pane in (page,child):
        assert pane.locator('html').evaluate("el => el.style.getPropertyValue('--board')") == '#123456'
    page.locator('#setClose').click()
    drag(page,0,1380,420,(700,38,700,812))
    drag(page,1,700,800,(0,444,1400,406))
    resize_split(page,0,100)
    drag(page,1,700,100,(0,38,1400,406))
    page.locator('#joinViews').click()
    page.locator('.project button:first-child').first.click()
    expect(page.locator('#q')).to_have_value('129')
    page.locator('.project button:last-child').first.click()
    expect(child.locator('#open')).to_be_hidden()
    expect(page.locator('#projects #open.add')).to_be_visible()
    page.locator('.project button:last-child').last.click()
    expect(page.locator('#open.primary')).to_be_visible()
    expect(page.locator('#projects')).to_be_hidden()
    assert not errors, errors
    browser.close()
