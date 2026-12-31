/**
 * Budget Database Service
 *
 * Handles all budget data persistence via DuckDB.
 *
 * DESIGN: Month-scoped categories
 * - Each month has its own complete set of categories (no template/override concept)
 * - Category IDs are UUIDs (not derived from name)
 * - Same category name can exist in different months with different configs
 * - Simpler ad-hoc queries (just filter by month)
 * - With several currencies, each has a budget of its own. Functions with a `currency`
 *   only read, replace and delete what's in that one. Without (null) it's everything,
 *   because there's only one.
 */

import type { PluginSDK } from "@treeline-money/plugin-sdk";
import type { BudgetCategory, BudgetConfig, BudgetConfigCategory, CoverageRow, Transfer, AmountSign } from "./types";

// Note: Tables are created by migrations in index.ts
// This file only contains data operations

function inCurrency(currency: string | null): { sql: string; params: string[] } {
  return currency ? { sql: "AND currency = ?", params: [currency] } : { sql: "", params: [] };
}

// ============================================================================
// CATEGORY OPERATIONS (Month-Scoped)
// ============================================================================

/**
 * Load all budget categories for a specific month
 */
export async function loadCategories(sdk: PluginSDK, month: string, currency: string | null): Promise<BudgetCategory[]> {
  const own = inCurrency(currency);
  const result = await sdk.query<unknown[]>(`
    SELECT
      category_id,
      type,
      name,
      expected,
      tags,
      require_all,
      amount_sign,
      sort_order,
      currency
    FROM plugin_budget.categories
    WHERE month = ? ${own.sql}
    ORDER BY type DESC, sort_order ASC
  `, [month, ...own.params]);

  return result.map((row) => ({
    id: row[0] as string,
    type: row[1] as "income" | "expense",
    category: row[2] as string,
    expected: row[3] as number,
    tags: (row[4] as string[]) || [],
    require_all: row[5] as boolean,
    amount_sign: row[6] as AmountSign | null,
    sort_order: Number(row[7]),
    currency: row[8] as string | null,
  }));
}

/**
 * Check if a month has any categories
 */
export async function hasCategories(sdk: PluginSDK, month: string): Promise<boolean> {
  const result = await sdk.query<unknown[]>(`
    SELECT COUNT(*) FROM plugin_budget.categories WHERE month = ?
  `, [month]);
  return (result[0]?.[0] as number) > 0;
}

/**
 * Save a single category (insert or update)
 */
export async function saveCategory(sdk: PluginSDK, month: string, category: BudgetCategory, sortOrder: number): Promise<void> {
  // Build parameterized tag list
  const tagListSql = category.tags.length > 0
    ? `list_value(${category.tags.map(() => '?').join(', ')})`
    : `[]::VARCHAR[]`;

  // Use JS-computed timestamp to avoid ICU extension dependency
  const now = new Date().toISOString();

  const params = [
    category.id,
    month,
    category.type,
    category.category,
    category.expected,
    ...category.tags,
    category.require_all,
    category.amount_sign,
    sortOrder,
    now,
    category.currency ?? null,
  ];

  await sdk.execute(
    `
    INSERT INTO plugin_budget.categories
      (category_id, month, type, name, expected, tags, require_all, amount_sign, sort_order, updated_at, currency)
    VALUES
      (?, ?, ?, ?, ?, ${tagListSql}, ?, ?, ?, ?::TIMESTAMP, ?)
    ON CONFLICT (category_id) DO UPDATE SET
      month = EXCLUDED.month,
      type = EXCLUDED.type,
      name = EXCLUDED.name,
      expected = EXCLUDED.expected,
      tags = EXCLUDED.tags,
      require_all = EXCLUDED.require_all,
      amount_sign = EXCLUDED.amount_sign,
      sort_order = EXCLUDED.sort_order,
      updated_at = EXCLUDED.updated_at,
      currency = EXCLUDED.currency
    `,
    params
  );
}

/**
 * Save all categories for a month: those in that currency that aren't in the list are gone.
 *
 * Only writes what's different. So nothing is lost if this stops halfway, and two devices
 * that change different categories don't change the same ones.
 */
export async function saveAllCategories(sdk: PluginSDK, month: string, categories: BudgetCategory[], currency: string | null): Promise<void> {
  const before = new Map((await loadCategories(sdk, month, currency)).map((cat) => [cat.id, cat]));

  for (let i = 0; i < categories.length; i++) {
    const cat = currency ? { ...categories[i], currency } : categories[i];
    if (!isSame(before.get(cat.id), { ...cat, sort_order: i })) {
      await saveCategory(sdk, month, cat, i);
    }
    before.delete(cat.id);
  }

  for (const id of before.keys()) {
    await deleteCategory(sdk, id);
  }
}

function isSame(a: BudgetCategory | undefined, b: BudgetCategory): boolean {
  const key = (cat: BudgetCategory) => JSON.stringify([
    cat.type, cat.category, Number(cat.expected), cat.tags, Boolean(cat.require_all),
    cat.amount_sign ?? null, cat.currency ?? null, cat.sort_order,
  ]);
  return a !== undefined && key(a) === key(b);
}

/**
 * Delete a category
 */
export async function deleteCategory(sdk: PluginSDK, categoryId: string): Promise<void> {
  await sdk.execute(
    `DELETE FROM plugin_budget.categories WHERE category_id = ?`,
    [categoryId]
  );
}

/**
 * Copy categories from one month to another
 * Creates new UUIDs for the target month
 */
export async function copyFromMonth(sdk: PluginSDK, sourceMonth: string, targetMonth: string, currency: string | null): Promise<BudgetCategory[]> {
  // Load source categories
  const sourceCategories = await loadCategories(sdk, sourceMonth, currency);

  if (sourceCategories.length === 0) {
    return [];
  }

  // Generate new UUIDs for target month
  const targetCategories = sourceCategories.map((cat) => ({
    ...cat,
    id: crypto.randomUUID(),
  }));

  // Save to target month
  await saveAllCategories(sdk, targetMonth, targetCategories, currency);

  return targetCategories;
}

/**
 * Get list of months that have budget data
 */
export async function getMonthsWithData(sdk: PluginSDK, currency: string | null): Promise<string[]> {
  const own = inCurrency(currency);
  const result = await sdk.query<unknown[]>(`
    SELECT DISTINCT month FROM plugin_budget.categories WHERE TRUE ${own.sql} ORDER BY month DESC
  `, own.params);
  return result.map((row) => row[0] as string);
}

// ============================================================================
// ROLLOVER OPERATIONS
// ============================================================================

/**
 * Load rollovers FROM a specific month (outgoing)
 */
export async function loadOutgoingRollovers(sdk: PluginSDK, sourceMonth: string, currency: string | null): Promise<Transfer[]> {
  const own = inCurrency(currency);
  const result = await sdk.query<unknown[]>(`
    SELECT rollover_id, from_category, to_category, to_month, amount
    FROM plugin_budget.rollovers
    WHERE source_month = ? ${own.sql}
  `, [sourceMonth, ...own.params]);

  return result.map((row) => ({
    id: row[0] as string,
    fromCategory: row[1] as string,
    toCategory: row[2] as string,
    amount: row[4] as number,
  }));
}

/**
 * Load rollovers TO a specific month (incoming)
 */
export async function loadIncomingRollovers(sdk: PluginSDK, targetMonth: string, currency: string | null): Promise<Transfer[]> {
  const own = inCurrency(currency);
  const result = await sdk.query<unknown[]>(`
    SELECT rollover_id, from_category, to_category, source_month, amount
    FROM plugin_budget.rollovers
    WHERE to_month = ? ${own.sql}
  `, [targetMonth, ...own.params]);

  return result.map((row) => ({
    id: row[0] as string,
    fromCategory: row[1] as string,
    toCategory: row[2] as string,
    amount: row[4] as number,
  }));
}

/**
 * Save a rollover
 */
export async function saveRollover(
  sdk: PluginSDK,
  sourceMonth: string,
  toMonth: string,
  rollover: Transfer,
  currency: string | null
): Promise<void> {
  await sdk.execute(
    `
    INSERT INTO plugin_budget.rollovers
      (rollover_id, source_month, from_category, to_category, to_month, amount, currency)
    VALUES
      (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (rollover_id) DO UPDATE SET
      from_category = EXCLUDED.from_category,
      to_category = EXCLUDED.to_category,
      to_month = EXCLUDED.to_month,
      amount = EXCLUDED.amount,
      currency = EXCLUDED.currency
    `,
    [rollover.id, sourceMonth, rollover.fromCategory, rollover.toCategory, toMonth, rollover.amount, currency]
  );
}

/**
 * Delete a rollover
 */
export async function deleteRollover(sdk: PluginSDK, rolloverId: string): Promise<void> {
  await sdk.execute(
    `DELETE FROM plugin_budget.rollovers WHERE rollover_id = ?`,
    [rolloverId]
  );
}

/**
 * Delete all rollovers from a specific month
 */
export async function deleteMonthRollovers(sdk: PluginSDK, sourceMonth: string, currency: string | null): Promise<void> {
  const own = inCurrency(currency);
  await sdk.execute(
    `DELETE FROM plugin_budget.rollovers WHERE source_month = ? ${own.sql}`,
    [sourceMonth, ...own.params]
  );
}

/** Rollovers know a category by its name. They go along when it gets another one. */
export async function renameInRollovers(
  sdk: PluginSDK, month: string, from: string, to: string, currency: string | null
): Promise<void> {
  const own = inCurrency(currency);
  await sdk.execute(
    `UPDATE plugin_budget.rollovers SET from_category = ? WHERE source_month = ? AND from_category = ? ${own.sql}`,
    [to, month, from, ...own.params]
  );
  await sdk.execute(
    `UPDATE plugin_budget.rollovers SET to_category = ? WHERE to_month = ? AND to_category = ? ${own.sql}`,
    [to, month, from, ...own.params]
  );
}

/**
 * Save the rollovers from a month: those that aren't in the list are gone.
 */
export async function saveMonthRollovers(
  sdk: PluginSDK,
  sourceMonth: string,
  toMonth: string,
  rollovers: Transfer[],
  currency: string | null
): Promise<void> {
  const before = await loadOutgoingRollovers(sdk, sourceMonth, currency);

  for (const rollover of rollovers) {
    await saveRollover(sdk, sourceMonth, toMonth, rollover, currency);
  }

  for (const old of before) {
    if (!rollovers.some((r) => r.id === old.id)) await deleteRollover(sdk, old.id);
  }
}

// ============================================================================
// CONVENIENCE FUNCTIONS
// ============================================================================

/**
 * Load the complete budget data for a month
 */
export async function loadMonthData(sdk: PluginSDK, month: string, currency: string | null): Promise<{
  categories: BudgetCategory[];
  outgoingRollovers: Transfer[];
  incomingRollovers: Transfer[];
}> {
  // Run all three queries in parallel
  const [categories, outgoingRollovers, incomingRollovers] = await Promise.all([
    loadCategories(sdk, month, currency),
    loadOutgoingRollovers(sdk, month, currency),
    loadIncomingRollovers(sdk, month, currency),
  ]);

  return {
    categories,
    outgoingRollovers,
    incomingRollovers,
  };
}

/**
 * Convert categories array to BudgetConfig format (for compatibility)
 */
export function categoriesToConfig(categories: BudgetCategory[]): BudgetConfig {
  const config: BudgetConfig = { income: {}, expenses: {} };
  const incomeOrder: string[] = [];
  const expensesOrder: string[] = [];

  for (const cat of categories) {
    const data: BudgetConfigCategory = {
      expected: cat.expected,
      tags: cat.tags,
    };
    if (cat.require_all) data.require_all = true;
    if (cat.amount_sign) data.amount_sign = cat.amount_sign;

    if (cat.type === "income") {
      config.income[cat.category] = data;
      incomeOrder.push(cat.category);
    } else {
      config.expenses[cat.category] = data;
      expensesOrder.push(cat.category);
    }
  }

  config.incomeOrder = incomeOrder;
  config.expensesOrder = expensesOrder;
  return config;
}

/**
 * Convert BudgetConfig to categories array (for migration)
 * Generates UUIDs for each category
 */
export function configToCategories(config: BudgetConfig): BudgetCategory[] {
  const result: BudgetCategory[] = [];

  // Get income categories in order
  const incomeNames = config.incomeOrder || Object.keys(config.income || {});
  for (const category of incomeNames) {
    const data = config.income?.[category];
    if (data) {
      result.push({
        id: crypto.randomUUID(),
        type: "income",
        category,
        expected: data.expected,
        tags: data.tags,
        require_all: data.require_all || false,
        amount_sign: data.amount_sign || null,
      });
    }
  }

  // Get expense categories in order
  const expenseNames = config.expensesOrder || Object.keys(config.expenses || {});
  for (const category of expenseNames) {
    const data = config.expenses?.[category];
    if (data) {
      result.push({
        id: crypto.randomUUID(),
        type: "expense",
        category,
        expected: data.expected,
        tags: data.tags,
        require_all: data.require_all || false,
        amount_sign: data.amount_sign || null,
      });
    }
  }

  return result;
}

/**
 * Check if the database has any budget categories at all
 * Used to determine if we need to run initial migration
 */
export async function hasBudgetData(sdk: PluginSDK): Promise<boolean> {
  const result = await sdk.query<unknown[]>(`
    SELECT COUNT(*) FROM plugin_budget.categories
  `);
  return (result[0]?.[0] as number) > 0;
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Helper to get previous month string
 */
export function getPreviousMonth(month: string): string {
  const [year, m] = month.split("-").map(Number);
  const prevDate = new Date(year, m - 2, 1);
  return `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, "0")}`;
}

// ============================================================================
// COVERAGE OPERATIONS
// ============================================================================

/**
 * Load coverage for a month: one row per transaction, with the budget
 * categories it matched. Defined by migrations 3 and 4 as plugin_budget.coverage(month)
 * so the UI, `tl doctor`, and agents share one definition of "matched".
 */
export async function loadCoverage(sdk: PluginSDK, month: string, currency: string | null): Promise<CoverageRow[]> {
  const own = inCurrency(currency);
  const result = await sdk.query<unknown[]>(`
    SELECT transaction_id, transaction_date, description, amount, tags,
           account_name, matched_categories, match_count
    FROM plugin_budget.coverage(?)
    WHERE TRUE ${own.sql}
    ORDER BY ABS(amount) DESC
  `, [month, ...own.params]);

  return result.map((row) => ({
    transaction_id: row[0] as string,
    transaction_date: row[1] as string,
    description: row[2] as string,
    amount: row[3] as number,
    tags: (row[4] as string[]) || [],
    account_name: row[5] as string,
    matched_categories: (row[6] as string[]) || [],
    match_count: Number(row[7] ?? 0),
  }));
}

/**
 * Tags the user has said don't need a budget category (transfers, etc.).
 * Global, not month-scoped.
 */
export async function loadIgnoredTags(sdk: PluginSDK): Promise<string[]> {
  const result = await sdk.query<unknown[]>(`
    SELECT tag FROM plugin_budget.ignored_tags ORDER BY tag
  `);
  return result.map((row) => row[0] as string);
}

export async function ignoreTag(sdk: PluginSDK, tag: string): Promise<void> {
  // JS-computed timestamp to avoid ICU extension dependency
  const now = new Date().toISOString();
  await sdk.execute(
    `INSERT INTO plugin_budget.ignored_tags (tag, created_at) VALUES (?, ?::TIMESTAMP)
     ON CONFLICT (tag) DO NOTHING`,
    [tag, now]
  );
}

export async function unignoreTag(sdk: PluginSDK, tag: string): Promise<void> {
  await sdk.execute(`DELETE FROM plugin_budget.ignored_tags WHERE tag = ?`, [tag]);
}
