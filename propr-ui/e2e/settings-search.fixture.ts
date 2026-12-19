import type { Page } from '@playwright/test';

export async function openSettingsSearchResult(page: Page, query: string, destination: string) {
  await page.getByRole('searchbox', { name: 'Search settings' }).fill(query);
  await page.getByRole('region', { name: 'Search results' })
    .getByRole('button', { name: destination, exact: true }).click();
}
