const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const path = require('node:path');

test('scheduled-tx injects Schedule button into claim toast and queues swap in demo mode', async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 664 } });
  let waiver = false;
  try {
    await page.route('https://www.fantrax.com/fxpa/req**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          responses: [
            {
              data: {
                warningMsg: waiver ? 'On waivers' : undefined,
                confirmResponses: [
                  {
                    claimEffectiveDateMsg: '<b>Claim</b> will be effective Period <b>46</b>',
                    defaultPosId: '304',
                    defaultStatusId: '1',
                  },
                ],
              },
            },
          ],
        }),
      });
    });

    await page.route('https://www.fantrax.com/fantasy/league/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body>
          <app-league-team-roster><div tab-icon-group><button class="tab-icon">F</button></div></app-league-team-roster>
          <player-tx-toast>
            <div class="tx-toast__table">
              <div class="tx-toast__table__row">
                <mat-icon>add</mat-icon>
                <scorer>
                  <figure class="scorer__image" style="background-image: url('https://fantraximg.com/si/headshots/NBA/hs04ewr_96_9.png');"></figure>
                  <div class="scorer__info"><div class="scorer__info__name"><a>K. Kuzma</a></div><div class="scorer__info__positions">SF,PF - MIL</div></div>
                </scorer>
              </div>
              <div class="tx-toast__table__row">
                <mat-icon>remove</mat-icon>
                <scorer>
                  <figure class="scorer__image" style="background-image: url('https://fantraximg.com/si/headshots/NBA/hs0527l_96_8.png');"></figure>
                  <div class="scorer__info"><div class="scorer__info__name"><a>L. Dort</a></div><div class="scorer__info__positions">SF,PF - ATL</div></div>
                </scorer>
              </div>
            </div>
            <div class="button-group">
              <button class="tx-toast__button--CANCEL" onclick="document.body.dataset.cancelled='1'">Cancel</button>
              <button class="tx-toast__button--SUBMIT_TX">Submit</button>
            </div>
          </player-tx-toast>
        </body></html>`,
      }),
    );

    await page.goto('https://www.fantrax.com/fantasy/league/nqdv8epumt8jbcgt/team/roster;teamId=80tz2h4tmt8klep0?tx=true');
    await page.evaluate(() => localStorage.setItem('fx-sched-owner', '1'));
    await page.addStyleTag({ path: path.join(__dirname, '..', 'styles', 'fantrax.css') });
    await page.addScriptTag({ path: path.join(__dirname, '..', 'scripts', 'scheduled-tx.js') });

    // A claim with no drop picked yet has no Schedule button
    await page.evaluate(() => {
      const rows = document.querySelectorAll('.tx-toast__table__row');
      window.__dropRow = rows[1];
      rows[1].remove();
    });
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.fx-sc-trigger-toast').count(), 0);
    await page.evaluate(() => document.querySelector('.tx-toast__table').append(window.__dropRow));

    // Schedule button appears once a drop is picked
    await page.locator('.fx-sc-trigger-toast').click({ timeout: 5000 });
    assert.match(await page.locator('.fx-sc-sheet').textContent(), /K\. Kuzma/);
    assert.match(await page.locator('.fx-sc-sheet').textContent(), /L\. Dort/);

    // Submit schedules it in Demo Mode and updates top-right badge to "1"
    assert.equal(await page.locator('input.fx-sc__tm').inputValue(), '07:00:00');
    await page.locator('input.fx-sc__tm').fill('07:00:30');
    await page.locator('input.fx-sc__tm').dispatchEvent('change');
    assert.match(await page.locator('.fx-sc__cta').textContent(), /07:00:30/);
    await page.locator('.fx-sc__cta').click();
    assert.equal(await page.locator('.fx-sc-pill__cnt').textContent(), '1');
    assert.match(await page.locator('.fx-sc__job').textContent(), /\+ K\. Kuzma/);
    assert.match(await page.locator('.fx-sc__job').textContent(), /L\. Dort/);

    // Another Fantrax account never sees the feature
    await page.evaluate(() => localStorage.setItem('fx-sched-owner', '0'));
    await page.goto('https://www.fantrax.com/fantasy/league/nqdv8epumt8jbcgt/team/roster;teamId=80tz2h4tmt8klep0?tx=true');
    await page.addScriptTag({ path: path.join(__dirname, '..', 'scripts', 'scheduled-tx.js') });
    await page.waitForTimeout(500);
    assert.equal(await page.locator('.fx-sc-trigger-toast, .fx-sc-pill').count(), 0);
    await page.evaluate(() => localStorage.setItem('fx-sched-owner', '1'));

    // A waiver player cannot be scheduled: no Schedule button
    waiver = true;
    await page.goto('https://www.fantrax.com/fantasy/league/nqdv8epumt8jbcgt/team/roster;teamId=80tz2h4tmt8klep0?tx=true');
    await page.addScriptTag({ path: path.join(__dirname, '..', 'scripts', 'scheduled-tx.js') });
    await page.waitForTimeout(800);
    assert.equal(await page.locator('.fx-sc-trigger-toast').count(), 0);
  } finally {
    await browser.close();
  }
});
