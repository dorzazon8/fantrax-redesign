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

test('scheduled-tx: IR activation and choosable check time are scheduled in demo mode', async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 664 } });
  try {
    const game = new Date(Date.now() + 3 * 3600000);
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const hr = game.getHours();
    const opp = `PHI<br/>${days[game.getDay()]} ${hr % 12 || 12}:${String(game.getMinutes()).padStart(2, '0')}${hr >= 12 ? 'PM' : 'AM'}`;
    const row = (id, name, posId, statusId, ePos, tip) => ({
      posId,
      statusId,
      eligiblePosIds: ePos,
      eligibleStatusIds: ['1', '2', '3'],
      scorer: { scorerId: id, name, shortName: name, posShortNames: 'PG', posIdsNoFlex: ['300'], teamShortName: 'ATL', icons: tip ? [{ tooltip: tip, typeId: '1' }] : [] },
      cells: [{ content: opp }],
    });
    const rpcCalls = [];
    await page.route('https://www.fantrax.com/fxpa/req**', async (route) => {
      rpcCalls.push(route.request().postData());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          responses: [
            {
              data: {
                tables: [
                  {
                    header: { cells: [{ key: 'opponent' }] },
                    rows: [
                      row('s1', 'Starter One', '300', '1', ['300', '307']),
                      row('b1', 'Bench One', '307', '2', ['300', '307']),
                      row('i1', 'Injured One', '307', '3', ['300', '307'], 'Calf - Probable - Expected return Dec 10'),
                    ],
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
        body: '<!doctype html><html><body><app-league-team-roster><div tab-icon-group><button class="tab-icon">F</button></div></app-league-team-roster></body></html>',
      }),
    );
    await page.goto('https://www.fantrax.com/fantasy/league/nqdv8epumt8jbcgt/team/roster;teamId=80tz2h4tmt8klep0');
    await page.evaluate(() => localStorage.setItem('fx-sched-owner', '1'));
    await page.addStyleTag({ path: path.join(__dirname, '..', 'styles', 'fantrax.css') });
    await page.addScriptTag({ path: path.join(__dirname, '..', 'scripts', 'scheduled-tx.js') });
    await page.locator('.fx-sc-pill').dispatchEvent('click');

    // If OUT: the check start can be moved earlier than the default 5 minutes
    await page.getByRole('button', { name: 'If OUT' }).click();
    await page.locator('.fx-sc__prow', { hasText: 'Starter One' }).click({ timeout: 5000 });
    await page.locator('.fx-sc__prow', { hasText: 'Bench One' }).click();
    assert.match(await page.locator('.fx-sc__preview').textContent(), /Checks every minute from/);
    await page.getByRole('button', { name: '1 h', exact: true }).click();
    const preview60 = await page.locator('.fx-sc__preview').textContent();
    await page.getByRole('button', { name: '5 min', exact: true }).click();
    assert.notEqual(preview60, await page.locator('.fx-sc__preview').textContent());

    // IR: depend on an IR player, pick who to drop, chain a move, review the summary, schedule as a dry-run
    await page.getByRole('button', { name: 'IR', exact: true }).click();
    // 1) tap the IR player (other players are not tappable yet)
    assert.equal(await page.locator('.fx-sc__rrow.is-tap').count(), 1);
    await page.locator('.fx-sc__rrow', { hasText: 'Injured One' }).click();
    // 2) tap the player to drop (IR players are not offered)
    assert.equal(await page.locator('.fx-sc__rrow.is-tap', { hasText: 'Injured One' }).count(), 0);
    await page.locator('.fx-sc__rrow', { hasText: 'Starter One' }).click();
    assert.match(await page.locator('.fx-sc__roster .is-dropped').textContent(), /Starter One/);
    // 3) the IR player is on the bench now: move him into the slot the dropped starter left open
    await page.locator('.fx-sc__rrow.is-tap', { hasText: 'Injured One' }).click();
    // Spots he can go to are tappable (the empty slot, the IR heading), everything else is greyed out
    assert.equal(await page.locator('.fx-sc__rrow.is-empty.is-target').count(), 1);
    assert.equal(await page.locator('.fx-sc__rhead--target').textContent(), 'Injured reserve · move here');
    await page.locator('.fx-sc__rrow.is-empty.is-target').click();
    assert.match(await page.locator('.fx-sc__log').textContent(), /Injured One → PG/);
    await page.getByRole('button', { name: /Review & schedule/ }).click();
    const summary = await page.locator('.fx-sc__preview', { hasText: 'Summary' }).textContent();
    assert.match(summary, /Drop Starter One/);
    assert.match(summary, /Injured One → PG/);
    assert.doesNotMatch(summary, /→ bench/);
    assert.match(await page.locator('.fx-sc__roster .fx-sc__today').first().textContent(), /^PHI \d{1,2}:\d{2}(AM|PM)$/);
    // The run time defaults to the first game start among the involved players (all three play 3 hours from now)
    const gameLocal = game;
    assert.equal(await page.locator('input.fx-sc__dt[type=date]').inputValue(), `${gameLocal.getFullYear()}-${String(gameLocal.getMonth() + 1).padStart(2, '0')}-${String(gameLocal.getDate()).padStart(2, '0')}`);
    assert.equal(await page.locator('input.fx-sc__tm').inputValue(), `${String(gameLocal.getHours()).padStart(2, '0')}:${String(gameLocal.getMinutes()).padStart(2, '0')}`);
    await page.locator('input.fx-sc__tm').fill('23:59');
    await page.locator('input.fx-sc__tm').dispatchEvent('change');
    await page.locator('input[type=checkbox]').check();
    await page.locator('.fx-sc__cta').click();
    const job = page.locator('.fx-sc__job');
    assert.match(await job.textContent(), /\+ Injured One \(from IR\)/);
    assert.match(await job.locator('.fx-sc__jobmsg').first().textContent(), /Only if Injured One has no injury tag or is P/);
    assert.deepEqual(await job.locator('.fx-sc__jobmoves li').allTextContents(), ['Injured One → PG']);
    assert.match(await job.textContent(), /− Starter One/);
    assert.match(await job.textContent(), /Injured One → PG/);
    assert.equal(rpcCalls.filter((b) => /createClaimDrop|confirmOrExecute/.test(b || '')).length, 0);
  } finally {
    await browser.close();
  }
});
