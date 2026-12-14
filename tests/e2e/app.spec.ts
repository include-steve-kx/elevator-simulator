import { expect, test } from '@playwright/test';

test('loads the simulator and operates primary controls', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /vertical transit/i })).toBeVisible();
  await expect(page.locator('#scene canvas')).toBeVisible();
  await expect(page.locator('#metric-waiting')).toHaveText(/\d+/);
  await expect(page.locator('[data-map-car="A"] .map-car-motion')).toContainText('STOPPED');
  const personModel = await page.request.get('/models/person.glb');
  expect(personModel.ok()).toBe(true);
  expect(Number(personModel.headers()['content-length'] ?? 0)).toBeGreaterThan(100_000);

  await page.getByRole('button', { name: 'Pause simulation' }).click();
  await expect(page.getByRole('button', { name: 'Resume simulation' })).toBeVisible();

  await page.getByRole('button', { name: 'PARAMETERS' }).click();
  await expect(page.getByRole('heading', { name: 'Parameters' })).toBeVisible();
  const arrival = page.locator('#arrival-rate');
  const arrivalOutput = page.locator('#arrival-output');
  await expect(arrival).toHaveValue('60');
  await expect(arrivalOutput).toHaveText('60 / min');
  await arrival.press('Home');
  await expect(arrivalOutput).toHaveText('0 / min');
  await arrival.press('End');
  await expect(arrivalOutput).toHaveText('120 / min');
  await page.getByRole('button', { name: 'APPLY + RESTART SYSTEM' }).click();
  await expect(page.locator('#form-message')).toContainText('System restarted');
  await expect(page.getByText('CYAN DOTTED WAKE / VISIBLE BEHIND MOVING CARS')).toBeVisible();
  await page.locator('#trails').uncheck();
  await expect(page.locator('#trails')).not.toBeChecked();
  await page.locator('#trails').check();
  await page.locator('#manual-origin').fill('1');
  await page.locator('#manual-destination').fill('15');
  await page.getByRole('button', { name: 'INJECT PASSENGER' }).click();
  await expect(page.locator('#form-message')).toContainText('Passenger');
});

test('supports keyboard selection and overview release', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('1');
  await expect(page.locator('#selection-panel')).toBeVisible();
  await expect(page.locator('#car-id')).toHaveText('A');
  await page.keyboard.press('Escape');
  await expect(page.locator('#selection-panel')).toBeHidden();
});

test('releases a followed car when empty scene space is clicked', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('1');
  await expect(page.locator('#selection-panel')).toBeVisible();
  const canvas = page.locator('#scene canvas');
  await canvas.click({ position: { x: 8, y: 8 }, force: true });
  await expect(page.locator('#selection-panel')).toBeHidden();
});

test('shows a collapsible live bank map and selects cars from it', async ({ page }) => {
  await page.goto('/');
  const map = page.locator('#bank-map');
  const toggle = page.locator('#bank-map-toggle');
  await expect(map).toBeVisible();
  await expect(page.locator('[data-map-car]')).toHaveCount(6);
  await expect(page.locator('[data-map-car="F"] .map-car-floor')).toHaveText('15');

  await page.locator('[data-map-car="F"]').click();
  await expect(page.locator('#selection-panel')).toBeVisible();
  await expect(page.locator('#car-id')).toHaveText('F');
  await expect(page.locator('[data-map-car="F"]')).toHaveClass(/selected/);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(map).toHaveClass(/collapsed/);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});

test('keeps the collapsed map clear of mobile transport controls', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const map = page.locator('#bank-map');
  const transport = page.locator('.transport');
  await expect(page.locator('#bank-map-toggle')).toHaveAttribute('aria-expanded', 'false');
  const mapBox = await map.boundingBox();
  const transportBox = await transport.boundingBox();
  expect(mapBox).not.toBeNull();
  expect(transportBox).not.toBeNull();
  expect((mapBox?.y ?? 0) + (mapBox?.height ?? 0)).toBeLessThan(transportBox?.y ?? 0);

  await page.locator('#bank-map-toggle').click();
  await page.locator('[data-map-car="A"]').click();
  await expect(page.locator('#bank-map-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#selection-panel')).toBeVisible();
});
