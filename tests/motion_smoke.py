"""Run after npm run build with Python Playwright and its Chromium installed.

Only the opt-in fictional browser fixture is used. Network requests stay local.
"""
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright


def serve(route):
    url = urlparse(route.request.url)
    root = Path("dist").resolve()
    path = (root / (url.path.lstrip("/") or "index.html")).resolve()
    if url.hostname == "localhost" and root in path.parents and path.is_file():
        route.fulfill(path=path)
    else:
        route.abort()


def moving(page):
    return page.locator(".canyon-canvas").evaluate("""async canvas => {
      const first = canvas.toDataURL();
      await new Promise(resolve => setTimeout(resolve, 300));
      return first !== canvas.toDataURL();
    }""")


def smoke(browser):
    page = browser.new_page(viewport={"width": 1440, "height": 975},
                            reduced_motion="no-preference")
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", serve)
    page.goto("http://localhost/")
    assert page.locator("#ob-add-truck").is_visible()
    assert moving(page)
    page.click("#ob-load-preview")
    page.wait_for_selector("#board-list")
    assert moving(page)
    first, second = '[data-drag-row="0"]', '[data-drag-row="1"]'

    def truck(selector):
        return page.locator(selector).get_attribute("data-truck-id")

    def start(source, target):
        page.hover(source)
        page.mouse.down()
        page.hover(target)
        page.wait_for_selector(".is-drop-target")

    # Record actual canvas return flights independently of the DOM assignment.
    page.evaluate("""() => {
      const draw = CanvasRenderingContext2D.prototype.fillText;
      window.labels = [];
      CanvasRenderingContext2D.prototype.fillText = function(label, ...args) {
        if (this.canvas.className !== 'canyon-canvas') window.labels.push(label);
        return draw.call(this, label, ...args);
      };
    }""")
    a, b = truck(first), truck(second)
    start(first, second)
    page.evaluate("window.dispatchEvent(new PointerEvent('pointercancel', {pointerId:1}))")
    page.mouse.up()
    assert (truck(first), truck(second)) == (a, b)

    start(first, second)
    page.mouse.up()
    page.wait_for_function("id => window.labels.includes(id)", arg=b)
    assert (truck(first), truck(second)) == (b, a)
    page.wait_for_timeout(800)
    spare = '[data-drag-spare="TRK-108"]'
    start(spare, second)
    page.evaluate("window.labels = []")
    page.mouse.up()
    page.wait_for_function("id => window.labels.includes(id)", arg=a)
    assert truck(second) == "TRK-108"
    assert page.locator(f'[data-drag-spare="{a}"]').count() == 1

    # Constrain the fixture to three visible rows and hold still near the edge.
    board = page.locator("#board-list")
    board.evaluate("el => el.style.maxHeight = '156px'")
    rect = board.bounding_box()
    page.hover(first)
    page.mouse.down()
    page.mouse.move(rect["x"] + 100, rect["y"] + 140)
    page.wait_for_function("""() => {
      const list = document.querySelector('#board-list');
      return list.scrollTop + list.clientHeight >= list.scrollHeight;
    }""")
    last = page.locator("[data-drag-row]").count() - 1
    page.wait_for_selector(f'.is-drop-target[data-row-index="{last}"]')
    page.mouse.up()
    assert truck(f'[data-drag-row="{last}"]') == b
    page.emulate_media(reduced_motion="reduce")
    page.reload()
    page.wait_for_selector("#welcome-road")
    assert not moving(page)
    assert not errors, errors


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch()
        try:
            smoke(chromium)
            print("Motion checks passed")
        finally:
            chromium.close()
