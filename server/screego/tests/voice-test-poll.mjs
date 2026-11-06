import assert from 'node:assert/strict';

// Poll in Node: this Playwright version treats a Promise returned by
// waitForFunction as truthy before the asynchronous predicate has resolved.
export async function pollBrowser(page, predicate, argument, timeout = 20000) {
    const deadline = Date.now() + timeout;
    do {
        if (await page.evaluate(predicate, argument) === true) return;
        await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail('browser condition did not become true before the deadline');
}
