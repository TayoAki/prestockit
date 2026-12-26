"""PS-06-21 synthetic HTML and buyer responses only. No network access."""

import sys

from playwright.sync_api import expect, sync_playwright


URL = "https://store.example.test/products/synthetic"
HTML = sys.stdin.read()


def check(browser, width):
    context = browser.new_context(
        viewport={"width": width, "height": 800},
        is_mobile=width < 720,
        has_touch=width < 720,
        service_workers="block",
    )
    unexpected = []

    def serve(route):
        req = route.request
        if req.url == URL and req.method == "GET":
            return route.fulfill(body=HTML, content_type="text/html")
        if req.url == "https://store.example.test/apps/stock-options/status" and req.method == "POST":
            return route.fulfill(json={
                "mode": "preorder", "plan": "21", "eta": "2099-09-01", "mail": True,
            })
        unexpected.append(req.resource_type)
        return route.abort()

    context.route("**/*", serve)
    try:
        page = context.new_page()
        page.set_default_timeout(3000)
        page.goto(URL)
        roots = page.locator('stock-options[data-mounted="true"]')
        expect(roots).to_have_count(3)
        for index in range(3):
            root = roots.nth(index)
            for selector in ["[data-buy]", "[data-notify]"]:
                button = root.locator(selector)
                expect(button).to_be_enabled()
                expect(button).to_have_css("font-weight", "700" if index == 0 else "400")
                expect(button).to_have_css("border-radius", "16px" if index == 0 else "0px")
                expect(button).to_have_css("border-top-width", "3px" if index == 0 else "1px")
                button.click(trial=True)
                assert button.bounding_box()["height"] >= 44
            terms = root.locator("[data-terms]")
            expect(terms).to_contain_text("Pay in full today")
            expect(terms).to_contain_text("12.00 USD")
            terms.scroll_into_view_if_needed()
            assert terms.evaluate("""el=>{
                const r=el.getBoundingClientRect();
                return r.width>0 && r.height>0 &&
                    el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
            }""")
            root.locator("[data-buy]").press("Enter")
            expect(root.locator("[data-ack]")).to_be_focused()
            root.locator("[data-withdraw] summary").click()
            expect(root.locator("[data-remove]")).to_have_css("border-radius","0px")
        expect(page.locator("#theme")).to_have_css("font-weight", "400")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert not unexpected
    finally:
        context.close()


with sync_playwright() as runner:
    browser = runner.chromium.launch(
        channel="chrome",
        chromium_sandbox=True,
        headless=True,
        proxy={"server": "http://127.0.0.1:1", "bypass": "<-loopback>"},
    )
    try:
        for size in (1366, 320):
            check(browser, size)
    finally:
        browser.close()
