import { test, expect } from 'playwright/test';
import { DEFAULT_TRANSCRIPT_LAYOUT, TRANSCRIPT_LAYOUT_KEY } from '../components/transcript/useTranscriptLayout';

async function getInlineWidthPx(locator: import('playwright/test').Locator): Promise<number> {
  const style = (await locator.getAttribute('style')) || '';
  const match = style.match(/width:\s*(\d+(?:\.\d+)?)px/);
  return match ? Number(match[1]) : 0;
}

test('approved workspace panels, presets, and persistence survive reload', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Transcripts', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Transcripts', exact: true })).toBeVisible();

  const toolbar = page.locator('.sp-workspace-toolbar');
  const episodes = toolbar.getByRole('button', { name: 'Episodes', exact: true });
  const inspector = toolbar.getByRole('button', { name: 'Inspector', exact: true });
  const presets = page.getByLabel('Layout preset');
  const rail = page.locator('.sp-rail');
  const firstEpisodeCard = page.locator('.sp-rail-card').first();

  await expect(firstEpisodeCard).toBeVisible({ timeout: 30_000 });
  await firstEpisodeCard.click();
  await expect(episodes).toHaveAttribute('aria-pressed', 'true');
  await expect(inspector).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.sp-inspector')).toBeVisible();

  await inspector.click();
  await expect(inspector).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.sp-inspector')).toHaveCount(0);

  const initialRailWidth = await getInlineWidthPx(rail);
  const resize = page.getByRole('separator', { name: 'Resize episode browser' });
  await resize.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => getInlineWidthPx(rail)).toBeGreaterThan(initialRailWidth);
  const resizedRailWidth = await getInlineWidthPx(rail);

  await presets.selectOption('no-episodes');
  await expect(episodes).toHaveAttribute('aria-pressed', 'false');
  await expect(rail).toHaveCount(0);

  const persisted = await page.evaluate(
    key => JSON.parse(localStorage.getItem(key) || '{}'),
    TRANSCRIPT_LAYOUT_KEY
  );
  expect(persisted).toMatchObject({
    episodeOpen: false,
    inspectorOpen: true,
    episodeWidth: resizedRailWidth,
  });

  await page.reload();
  await page.getByRole('button', { name: 'Transcripts', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Show episode browser' })).toBeVisible();

  await page.getByRole('button', { name: 'Show episode browser' }).click();
  await expect(rail).toHaveAttribute('style', new RegExp(`width: ${resizedRailWidth}px`));
  await expect(page.locator('.sp-rail-card').first()).toBeVisible({ timeout: 30_000 });
  await page.locator('.sp-rail-card').first().click();
  await expect(episodes).toHaveAttribute('aria-pressed', 'true');
  await expect(inspector).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.sp-inspector')).toBeVisible();

  await toolbar.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(episodes).toHaveAttribute('aria-pressed', 'true');
  await expect(inspector).toHaveAttribute('aria-pressed', 'true');
  await expect(rail).toHaveAttribute('style', new RegExp(`width: ${DEFAULT_TRANSCRIPT_LAYOUT.episodeWidth}px`));
  await expect(page.locator('.sp-inspector')).toHaveAttribute(
    'style',
    new RegExp(`width: ${DEFAULT_TRANSCRIPT_LAYOUT.inspectorWidth}px`)
  );

  await presets.selectOption('minimal');
  await expect(episodes).toHaveAttribute('aria-pressed', 'false');
  await expect(inspector).toHaveAttribute('aria-pressed', 'false');
});

test('approved inspector modules and panels work against real indexed recordings', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Transcripts', exact: true }).click();

  const readyFilter = page.getByRole('button', { name: /^Ready\s*\(/ });
  await expect(readyFilter).toBeVisible({ timeout: 30_000 });
  await readyFilter.click();

  const episodes = page.locator('.sp-rail-card', { hasText: 'Transcript Ready' });
  await expect(episodes.first()).toBeVisible({ timeout: 30_000 });
  const firstName = await episodes.first().locator('p').first().innerText();
  await episodes.filter({ hasText: firstName }).first().click();

  await expect(page.locator('.sp-turn-list .sp-turn').first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('tab', { name: 'Details', exact: true })).toHaveAttribute('aria-selected', 'true');

  const details = page.getByRole('button', { name: 'Episode Details' });
  await expect(details).toHaveAttribute('aria-expanded', 'true');
  await details.click();
  await expect(details).toHaveAttribute('aria-expanded', 'false');
  await details.click();

  await page.getByRole('tab', { name: 'Speakers', exact: true }).click();
  await expect(page.getByText(/diarized speakers/i)).toBeVisible();
  await page.getByRole('tab', { name: 'Details', exact: true }).click();

  await page.getByRole('button', { name: 'Add tag', exact: true }).click();
  const tagDialog = page.getByRole('dialog');
  await expect(tagDialog).toBeVisible();
  await tagDialog.getByRole('textbox').fill('UAP');
  await tagDialog.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(page.getByRole('button', { name: /^UAP/ })).toBeVisible();

  const inspectorEl = page.locator('.sp-inspector');
  const initialInspectorWidth = await getInlineWidthPx(inspectorEl);
  const resize = page.getByRole('separator', { name: 'Resize inspector' });
  await resize.focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => getInlineWidthPx(inspectorEl)).toBeGreaterThan(initialInspectorWidth);

  await expect(episodes.filter({ hasText: firstName }).first()).toBeVisible();
});
