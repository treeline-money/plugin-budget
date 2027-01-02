<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import type { PluginSDK } from "@treeline-money/plugin-sdk";
  import type { Snippet } from "svelte";
  import type { BudgetCategory, BudgetActual, BudgetType, AmountSign, CoverageRow, Transaction, Transfer } from "./types";
  import * as budgetDb from "./db";
  import Ask from "./Ask.svelte";
  import CurrencyTabs from "./CurrencyTabs.svelte";
  import { loadCurrencies } from "./currencies";

  // Props from plugin SDK
  const { sdk }: { sdk: PluginSDK } = $props();

  // Each currency has a budget of its own. Everything here is about the one that's shown.
  let currencies = $state<string[]>([]);
  let chosenCurrency = $state<string | null>(null);
  let currency = $derived(currencies.find(c => c === chosenCurrency) ?? currencies[0]);
  // Only needed if there are several
  let ownCurrency = $derived(currencies.length > 1 ? currency : null);

  // State
  let categories = $state<BudgetCategory[]>([]);
  let actuals = $state<BudgetActual[]>([]);
  let isLoading = $state(true);
  let error = $state<string | null>(null);

  // Month selection
  let availableMonths = $state<string[]>([]);
  let selectedMonth = $state<string>("");
  let showCopyFromPrevious = $state(false);
  let copySourceMonth = $state<string | null>(null);
  let monthsWithData = $state<string[]>([]);

  // Current month helper
  function getCurrentMonth(): string {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }
  let isCurrentMonth = $derived(selectedMonth === getCurrentMonth());

  // Account filtering
  let allAccounts = $state<string[]>([]);
  let selectedAccounts = $state<string[]>([]);

  // Navigation
  let cursorIndex = $state(0);
  let containerEl: HTMLDivElement | null = null;

  // Transaction drill-down
  let showTransactions = $state(false);
  let drillDownCategory = $state<BudgetActual | null>(null);
  let drillDownTransactions = $state<Transaction[]>([]);
  let drillDownLoading = $state(false);

  // Coverage: which transactions matched 0 or 2+ budget categories this month
  let coverageRows = $state<CoverageRow[]>([]);
  let ignoredTags = $state<string[]>([]);
  let showCoverage = $state(false);
  let showIgnoredTags = $state(false);

  // Context menu state
  let contextMenuActual = $state<BudgetActual | null>(null);
  let contextMenuPos = $state({ x: 0, y: 0 });

  // Legacy row menu state (kept for compatibility)
  let menuOpenForId = $state<string | null>(null);

  function closeMenu() {
    menuOpenForId = null;
    contextMenuActual = null;
  }

  function toggleMenu(id: string, e: MouseEvent) {
    e.stopPropagation();
    menuOpenForId = menuOpenForId === id ? null : id;
  }

  function handleContextMenu(actual: BudgetActual, e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    contextMenuActual = actual;
    contextMenuPos = { x: e.clientX, y: e.clientY };
  }

  // Editor state
  let isEditing = $state(false);
  let editingCategory = $state<BudgetCategory | null>(null);
  let editorForm = $state({
    type: "expense" as BudgetType,
    category: "",
    expected: 0,
    tags: "",
    require_all: false,
    amount_sign: null as AmountSign | null,
  });

  // Transfer state
  let incomingTransfers = $state<Transfer[]>([]);
  let outgoingTransfers = $state<Transfer[]>([]);

  // Reset modal state
  let showResetModal = $state(false);
  let resetSourceMonth = $state<string | null>(null);

  // Transfer modal state
  let showTransferModal = $state(false);
  let transferSourceCategory = $state<string>("");
  let transferSourceVariance = $state<number>(0);
  let transferStorageMonth = $state<string>("");
  let transferTargetCategory = $state<string>("");
  let isEditingIncoming = $state(false);
  interface TransferRow {
    id: string;
    toCategory: string;
    amount: number;
  }
  let transferRows = $state<TransferRow[]>([]);
  let isEditingTransfers = $state(false);

  // Rollovers modal state — single modal used for both header button and copy flow
  let showRolloversModal = $state(false);
  let rolloversFromMonth = $state<string>("");  // source month for rollovers
  let rolloversFromCopy = $state(false);  // true if opened from copy flow

  function openRolloversModal() {
    rolloversFromMonth = selectedMonth;
    rolloversFromCopy = false;
    const outgoing = outgoingTransfers;
    copyRolloverRows = budgetActuals.flatMap(actual => {
      const balance = getCategoryBalance(actual.category);
      // One category can roll over to several
      const existing = outgoing.filter(t => t.fromCategory === actual.category);
      if (existing.length === 0) {
        return [{ category: actual.category, toCategory: actual.category, balance, rolloverAmount: 0 }];
      }
      return existing.map(t => ({
        id: t.id,
        category: actual.category,
        toCategory: t.toCategory,
        balance,
        rolloverAmount: roundToCents(t.amount),
      }));
    });
    showRolloversModal = true;
  }

  function openRolloversModalFromCopy(rows: CopyRolloverRow[], sourceMonth: string) {
    rolloversFromMonth = sourceMonth;
    rolloversFromCopy = true;
    copyRolloverRows = rows;
    showRolloversModal = true;
  }

  function closeRolloversModal() {
    showRolloversModal = false;
    copyRolloverRows = [];
    rolloversFromMonth = "";
    if (rolloversFromCopy) {
      showCopyFromPrevious = false;
      copySourceMonth = null;
      rolloversFromCopy = false;
    }
    containerEl?.focus();
  }

  async function saveRolloversFromModal(): Promise<void> {
    if (!rolloversFromMonth) return;
    const toMonth = getNextMonth(rolloversFromMonth);
    // Replace all rollovers from this month with the modal's rows
    const newRollovers: Transfer[] = copyRolloverRows
      .filter(r => r.rolloverAmount !== 0)
      .map(r => ({
        id: r.id ?? generateTransferId(),
        fromCategory: r.category,
        toCategory: r.toCategory,
        amount: roundToCents(r.rolloverAmount),
      }));
    await budgetDb.saveMonthRollovers(sdk, rolloversFromMonth, toMonth, newRollovers, ownCurrency);
    await loadCategories();
    closeRolloversModal();
  }

  // All known tags for autocomplete
  let allTags = $state<string[]>([]);

  // Trend data
  interface TrendData {
    month: string;
    actual: number;
  }
  // Trend data for currently selected category (loaded on-demand)
  let categoryTrend = $state<TrendData[]>([]);

  // TagInput autocomplete state
  let tagAutocompleteIndex = $state(-1);

  // Derived state
  let incomeActuals = $derived(actuals.filter(a => a.type === "income"));
  let budgetActuals = $derived(actuals.filter(a => a.type === "expense"));
  let allActuals = $derived([...incomeActuals, ...budgetActuals]);

  let currentActual = $derived(allActuals[cursorIndex]);
  let currentCategory = $derived(categories.find(c => c.id === currentActual?.id));

  let currentIncomingTransfers = $derived(
    currentActual ? incomingTransfers.filter(t => t.toCategory === currentActual.category) : []
  );
  let currentOutgoingTransfers = $derived(
    currentActual ? outgoingTransfers.filter(t => t.fromCategory === currentActual.category) : []
  );
  let currentIncomingNet = $derived(roundToCents(currentIncomingTransfers.reduce((sum, t) => sum + t.amount, 0)));
  let currentOutgoingNet = $derived(roundToCents(currentOutgoingTransfers.reduce((sum, t) => sum + t.amount, 0)));

  function getCategoryIncomingRollover(categoryName: string): number {
    return roundToCents(incomingTransfers
      .filter(t => t.toCategory === categoryName)
      .reduce((sum, t) => sum + t.amount, 0));
  }

  let incomeSummary = $derived.by(() => {
    const expected = incomeActuals.reduce((sum, a) => sum + a.expected, 0);
    const actual = incomeActuals.reduce((sum, a) => sum + a.actual, 0);
    const percent = expected > 0 ? Math.floor((actual / expected) * 100) : 0;
    const balance = roundToCents(incomeActuals.reduce((sum, a) => sum + getCategoryIncomingRollover(a.category) + a.variance, 0));
    return { expected, actual, percent, balance };
  });

  let budgetSummary = $derived.by(() => {
    const expected = budgetActuals.reduce((sum, a) => sum + a.expected, 0);
    const actual = budgetActuals.reduce((sum, a) => sum + a.actual, 0);
    const percent = expected > 0 ? Math.floor((actual / expected) * 100) : 0;
    const balance = roundToCents(budgetActuals.reduce((sum, a) => sum + getCategoryIncomingRollover(a.category) + a.variance, 0));
    return { expected, actual, percent, balance };
  });

  let rolloverSummary = $derived.by(() => {
    const total = roundToCents(outgoingTransfers.reduce((sum, t) => sum + t.amount, 0));
    const count = new Set(outgoingTransfers.map(t => t.fromCategory)).size;
    return { total, count };
  });

  // What's left: what came in, without what went out, and with what came from last month. The
  // plan doesn't matter here, because it doesn't have to assign all of the income.
  let leftOver = $derived.by(() => {
    if (incomeActuals.length === 0) return budgetSummary.balance; // Only spending is tracked: what's left of the plan
    const carried = [...incomeActuals, ...budgetActuals].reduce((sum, a) => sum + getCategoryIncomingRollover(a.category), 0);
    return roundToCents(incomeSummary.actual - budgetSummary.actual + carried);
  });

  // Month pacing - compare % of budget spent vs % of month elapsed
  let monthPacing = $derived.by(() => {
    // Parse selectedMonth (YYYY-MM format) to get days info
    const [year, month] = selectedMonth.split('-').map(Number);
    const lastDay = new Date(year, month, 0); // Last day of the month
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const totalDays = lastDay.getDate();
    const dayOfMonth = Math.min(Math.max(today.getDate(), 1), totalDays);

    // Determine month type
    const selectedDate = new Date(year, month - 1, 1);
    const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const isCurrentMonth = today.getFullYear() === year && today.getMonth() === month - 1;
    const isPastMonth = selectedDate < currentMonthStart;
    const isFutureMonth = selectedDate > currentMonthStart;

    // Time elapsed: 100% for past, 0% for future, actual for current
    const monthElapsedPercent = isPastMonth ? 100 : (isFutureMonth ? 0 : Math.round((dayOfMonth / totalDays) * 100));
    const daysRemaining = isCurrentMonth ? totalDays - dayOfMonth : 0;

    // Budget spent percent (expenses only)
    const spentPercent = budgetSummary.percent;

    // Pacing: negative means ahead (spent less than time elapsed), positive means behind
    const pacingDiff = spentPercent - monthElapsedPercent;

    return {
      monthElapsedPercent,
      daysRemaining,
      spentPercent,
      pacingDiff,
      isCurrentMonth,
      isPastMonth,
      isFutureMonth,
      totalDays,
      dayOfMonth
    };
  });

  // Tag autocomplete suggestions
  let tagSuggestions = $derived.by(() => {
    if (!editorForm.tags || allTags.length === 0) return [];
    const parts = editorForm.tags.split(",");
    const partial = parts[parts.length - 1].trim().toLowerCase();
    if (!partial || partial.length < 1) return [];
    if (allTags.some(tag => tag.toLowerCase() === partial)) return [];
    const enteredTags = parts.slice(0, -1).map(t => t.trim().toLowerCase());
    return allTags
      .filter(tag => {
        const tagLower = tag.toLowerCase();
        if (enteredTags.includes(tagLower)) return false;
        return tagLower.startsWith(partial);
      })
      .slice(0, 8);
  });

  async function saveCategoriesToDb(cats: BudgetCategory[]): Promise<void> {
    if (!selectedMonth) return;
    await budgetDb.saveAllCategories(sdk, selectedMonth, cats, ownCurrency);
  }

  // Rollover step during copy flow
  interface CopyRolloverRow {
    id?: string; // If it's saved already
    category: string;
    toCategory: string;
    balance: number;
    rolloverAmount: number;
  }
  let copyRolloverRows = $state<CopyRolloverRow[]>([]);

  async function copyFromSourceMonth(): Promise<void> {
    if (!selectedMonth || !copySourceMonth) return;
    try {
      // Copy categories first
      const copiedCategories = await budgetDb.copyFromMonth(sdk, copySourceMonth, selectedMonth, ownCurrency);
      if (copiedCategories.length === 0) return;
      categories = copiedCategories;
      await calculateActuals();

      {
        // Load source month data to compute balances for rollover modal
        const sourceData = await budgetDb.loadMonthData(sdk, copySourceMonth, ownCurrency);
        const sourceCategories = sourceData.categories;
        const sourceIncoming = sourceData.incomingRollovers;
        const expenseCategories = sourceCategories.filter(c => c.type === 'expense');

        if (expenseCategories.length > 0) {
          const { sql: accountSql, params: accountParams } = buildAccountFilterWithParams();
          const rows: CopyRolloverRow[] = [];
          for (const cat of expenseCategories) {
            const signFilter = cat.amount_sign === 'positive' ? 'AND amount > 0'
              : cat.amount_sign === 'negative' ? 'AND amount < 0' : '';
            const matchMode = cat.require_all ? 'AND' : 'OR';
            const tagConditions = cat.tags.map(() =>
              `list_contains(tags, ?)`
            ).join(` ${matchMode} `);
            const result = await sdk.query<unknown[]>(
              `SELECT COALESCE(SUM(amount), 0) FROM transactions
               WHERE strftime('%Y-%m', transaction_date) = ?
               ${accountSql}
               ${signFilter}
               AND (${tagConditions || 'FALSE'})`,
              [copySourceMonth, ...accountParams, ...cat.tags]
            );
            // What came back (a refund, say) makes it less, also below zero.
            const actual = -(Number(result[0]?.[0]) || 0);
            const variance = roundToCents(cat.expected - actual);
            const incoming = roundToCents(sourceIncoming
              .filter(t => t.toCategory === cat.category)
              .reduce((sum, t) => sum + t.amount, 0));
            const balance = roundToCents(incoming + variance);
            rows.push({ category: cat.category, toCategory: cat.category, balance, rolloverAmount: balance });
          }
          // Open the unified rollovers modal
          openRolloversModalFromCopy(rows, copySourceMonth);
          return;
        }
      }
      // No expense categories — done
      showCopyFromPrevious = false;
      copySourceMonth = null;
    } catch (e) {
      console.error("Failed to copy from source month:", e);
    }
  }

  function getCategoryBalance(categoryName: string): number {
    const actual = budgetActuals.find(a => a.category === categoryName);
    if (!actual) return 0;
    const incomingRollover = getCategoryIncomingRollover(actual.category);
    return roundToCents(incomingRollover + actual.variance);
  }

  function addRolloverRow() {
    const firstCategory = budgetActuals[0]?.category ?? '';
    copyRolloverRows = [...copyRolloverRows, {
      category: firstCategory,
      toCategory: firstCategory,
      balance: getCategoryBalance(firstCategory),
      rolloverAmount: 0,
    }];
  }

  function removeRolloverRow(index: number) {
    copyRolloverRows = copyRolloverRows.filter((_, i) => i !== index);
  }

  function copyRolloverAll() {
    copyRolloverRows = budgetActuals.map(actual => {
      const balance = getCategoryBalance(actual.category);
      return {
        category: actual.category,
        toCategory: actual.category,
        balance,
        rolloverAmount: balance,
      };
    });
  }

  function copyRolloverNone() {
    copyRolloverRows = copyRolloverRows.map(r => ({
      ...r,
      rolloverAmount: 0,
    }));
  }


  function findNearestMonth(targetMonth: string, availableMonths: string[]): string | null {
    if (availableMonths.length === 0) return null;
    const targetDate = new Date(targetMonth + "-01");
    let nearest: string | null = null;
    let nearestDistance = Infinity;
    for (const month of availableMonths) {
      if (month === targetMonth) continue;
      const monthDate = new Date(month + "-01");
      const distance = Math.abs(monthDate.getTime() - targetDate.getTime());
      const isMoreRecent = monthDate > targetDate;
      const adjustedDistance = isMoreRecent ? distance * 0.9 : distance;
      if (adjustedDistance < nearestDistance) {
        nearestDistance = adjustedDistance;
        nearest = month;
      }
    }
    return nearest;
  }

  async function startFresh(): Promise<void> {
    if (!selectedMonth) return;
    categories = [];
    showCopyFromPrevious = false;
    copySourceMonth = null;
  }

  async function openResetModal(): Promise<void> {
    monthsWithData = await budgetDb.getMonthsWithData(sdk, ownCurrency);
    const otherMonths = monthsWithData.filter(m => m !== selectedMonth);
    const prevMonth = budgetDb.getPreviousMonth(selectedMonth);
    resetSourceMonth = otherMonths.includes(prevMonth) ? prevMonth : findNearestMonth(selectedMonth, otherMonths);
    showResetModal = true;
  }

  function closeResetModal(): void {
    showResetModal = false;
    resetSourceMonth = null;
  }

  async function resetFromMonth(): Promise<void> {
    if (!selectedMonth || !resetSourceMonth) return;
    try {
      const copiedCategories = await budgetDb.copyFromMonth(sdk, resetSourceMonth, selectedMonth, ownCurrency);
      await budgetDb.deleteMonthRollovers(sdk, selectedMonth, ownCurrency);
      categories = copiedCategories;
      outgoingTransfers = [];
      closeResetModal();
      await calculateActuals();
    } catch (e) {
      console.error("Failed to reset from month:", e);
    }
  }

  async function deleteBudget(): Promise<void> {
    if (!selectedMonth) return;
    await budgetDb.saveAllCategories(sdk, selectedMonth, [], ownCurrency);
    await budgetDb.deleteMonthRollovers(sdk, selectedMonth, ownCurrency);
    categories = [];
    outgoingTransfers = [];
    closeResetModal();
    await loadCategories();
    await calculateActuals();
  }

  async function loadAllAccounts() {
    const result = await sdk.query<unknown[]>(`SELECT DISTINCT account_name FROM transactions WHERE account_name IS NOT NULL AND account_name != '' ORDER BY account_name`);
    allAccounts = result.map(r => r[0] as string);
  }

  async function loadAllTags() {
    const result = await sdk.query<unknown[]>(`
      WITH unnested AS (
        SELECT UNNEST(tags) as tag FROM transactions WHERE tags IS NOT NULL AND len(tags) > 0
      )
      SELECT tag, COUNT(*) as cnt FROM unnested GROUP BY tag ORDER BY cnt DESC
    `);
    allTags = result.map(r => r[0] as string);
  }

  async function loadCategoriesFromDb() {
    const month = selectedMonth;
    if (!month) return;
    try {
      const monthData = await budgetDb.loadMonthData(sdk, month, ownCurrency);
      if (month !== selectedMonth) return; // Somebody went on to another month
      if (monthData.categories.length === 0) {
        monthsWithData = await budgetDb.getMonthsWithData(sdk, ownCurrency);
        const otherMonths = monthsWithData.filter(m => m !== selectedMonth);
        if (otherMonths.length === 0) {
          categories = [];
          showCopyFromPrevious = false;
          copySourceMonth = null;
        } else {
          categories = [];
          copySourceMonth = findNearestMonth(selectedMonth, otherMonths);
          showCopyFromPrevious = true;
        }
      } else {
        categories = monthData.categories;
        showCopyFromPrevious = false;
        copySourceMonth = null;
        monthsWithData = [];
      }
      outgoingTransfers = monthData.outgoingRollovers;
      incomingTransfers = monthData.incomingRollovers;
    } catch (e) {
      console.error("Failed to load categories:", e);
      categories = [];
    }
  }

  async function loadCategories() {
    await loadCategoriesFromDb();
  }

  function buildAccountFilterWithParams(): { sql: string; params: (string | number | boolean | null)[] } {
    const own = ownCurrency ? { sql: "AND currency = ?", params: [ownCurrency] } : { sql: "", params: [] };
    if (selectedAccounts.length === 0) return own;
    const placeholders = selectedAccounts.map(() => '?').join(', ');
    return {
      sql: `AND account_name IN (${placeholders}) ${own.sql}`,
      params: [...selectedAccounts, ...own.params]
    };
  }

  function buildTagConditionWithParams(tags: string[], requireAll: boolean): { sql: string; params: (string | number | boolean | null)[] } {
    if (requireAll) {
      const conditions = tags.map(() => `list_contains(tags, ?)`);
      return { sql: conditions.join(' AND '), params: [...tags] };
    } else {
      const placeholders = tags.map(() => '?').join(', ');
      return { sql: `list_has_any(tags, list_value(${placeholders}))`, params: [...tags] };
    }
  }

  // Helper: Check if transaction tags match category criteria
  function transactionMatchesCategory(txTags: string[], cat: BudgetCategory): boolean {
    if (cat.tags.length === 0) return false;
    if (cat.require_all) {
      return cat.tags.every(tag => txTags.includes(tag));
    } else {
      return cat.tags.some(tag => txTags.includes(tag));
    }
  }

  async function findCurrencies() {
    const settings = await sdk.settings.get<{ currency?: string }>();
    if (settings.currency) chosenCurrency = settings.currency;
    currencies = await loadCurrencies(sdk, "transactions", ["plugin_budget.categories", "plugin_budget.rollovers"]);
  }

  async function chooseCurrency(chosen: string) {
    chosenCurrency = chosen;
    cursorIndex = 0;
    await sdk.settings.set({ ...(await sdk.settings.get()), currency: chosen });
    await loadCategories();
    await calculateActuals();
  }

  // Batched: Load all transactions for a month, compute actuals in JS
  async function calculateActualsForMonth(month: string): Promise<BudgetActual[]> {
    if (!month || categories.length === 0) return [];
    const accountFilter = buildAccountFilterWithParams();

    // Single query: get all transactions for the month
    const sql = `SELECT tags, amount FROM transactions
      WHERE strftime('%Y-%m', transaction_date) = ? ${accountFilter.sql}`;
    const params = [month, ...accountFilter.params];

    try {
      const rows = await sdk.query<unknown[]>(sql, params);
      const transactions = rows.map(row => ({
        tags: (row[0] as string[]) || [],
        amount: row[1] as number
      }));

      // Compute totals for each category in JS
      // Expenses: flip sign so spending is positive, net income is negative
      // Income: keep as-is (positive = received)
      return categories.map(cat => {
        let sum = 0;
        for (const tx of transactions) {
          if (!transactionMatchesCategory(tx.tags, cat)) continue;
          // Apply amount_sign filter
          if (cat.amount_sign === "positive" && tx.amount <= 0) continue;
          if (cat.amount_sign === "negative" && tx.amount >= 0) continue;
          sum += tx.amount;
        }
        const total = cat.type === "expense" ? -sum || 0 : sum || 0;
        const variance = cat.type === "income" ? total - cat.expected : cat.expected - total;
        const percentUsed = cat.expected > 0 ? Math.max(0, Math.floor((total / cat.expected) * 100)) : (total > 0 ? 100 : 0);
        return { id: cat.id, type: cat.type, category: cat.category, expected: cat.expected, actual: total, variance, percentUsed };
      });
    } catch {
      return categories.map(cat => ({
        id: cat.id, type: cat.type, category: cat.category, expected: cat.expected, actual: 0, variance: cat.type === "income" ? -cat.expected : cat.expected, percentUsed: 0
      }));
    }
  }

  async function calculateActuals() {
    const month = selectedMonth;
    const result = await calculateActualsForMonth(month);
    if (month !== selectedMonth) return;
    actuals = result;
    await loadCoverage();
  }

  // ==========================================================================
  // Coverage: transactions matching 0 or 2+ categories (additive to actuals)
  // ==========================================================================

  async function loadCoverage() {
    if (!selectedMonth) {
      coverageRows = [];
      return;
    }
    try {
      const [rows, ignored] = await Promise.all([
        budgetDb.loadCoverage(sdk, selectedMonth, ownCurrency),
        budgetDb.loadIgnoredTags(sdk),
      ]);
      coverageRows = rows;
      ignoredTags = ignored;
    } catch (e) {
      // Migration 3 may not have run yet (older database) - coverage is optional
      console.warn("Coverage unavailable:", e);
      coverageRows = [];
      ignoredTags = [];
    }
  }

  // Account filter is applied here rather than in SQL, matching the drill-downs
  let filteredCoverage = $derived(
    selectedAccounts.length === 0
      ? coverageRows
      : coverageRows.filter(r => selectedAccounts.includes(r.account_name))
  );

  let doubleCounted = $derived(filteredCoverage.filter(r => r.match_count > 1));
  let untaggedRows = $derived(filteredCoverage.filter(r => r.tags.length === 0));

  interface UnbudgetedGroup {
    tag: string;
    total: number;
    txns: CoverageRow[];
  }

  let unbudgetedGroups = $derived.by<UnbudgetedGroup[]>(() => {
    const groups = new Map<string, UnbudgetedGroup>();
    for (const row of filteredCoverage) {
      if (row.match_count !== 0 || row.tags.length === 0) continue;
      for (const tag of row.tags) {
        if (ignoredTags.includes(tag)) continue;
        let group = groups.get(tag);
        if (!group) {
          group = { tag, total: 0, txns: [] };
          groups.set(tag, group);
        }
        group.total += row.amount;
        group.txns.push(row);
      }
    }
    return Array.from(groups.values()).sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
  });

  let coverageTotal = $derived(doubleCounted.length + unbudgetedGroups.length + untaggedRows.length);

  let coverageSummary = $derived([
    doubleCounted.length > 0 ? `${doubleCounted.length} counted twice` : null,
    unbudgetedGroups.length > 0 ? `${unbudgetedGroups.length} unbudgeted tag${unbudgetedGroups.length === 1 ? "" : "s"}` : null,
    untaggedRows.length > 0 ? `${untaggedRows.length} untagged` : null,
  ].filter(Boolean).join(" \u00b7 "));

  // Tags this month's categories actually watch - used for the typo hint
  let categoryTags = $derived([...new Set(categories.flatMap(c => c.tags))]);

  // Levenshtein distance, iterative two-row version (no library)
  function levenshtein(a: string, b: string): number {
    if (a === b) return 0;
    if (a.length === 0) return b.length;
    if (b.length === 0) return a.length;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const curr = [i];
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
      }
      prev = curr;
    }
    return prev[b.length];
  }

  // Nearest tag one of this month's categories watches, if it's close enough
  // to be worth asking about. A hint, never a conclusion.
  function similarCategoryTag(tag: string): string | null {
    let best: string | null = null;
    let bestDistance = 3;
    for (const candidate of categoryTags) {
      const distance = levenshtein(tag.toLowerCase(), candidate.toLowerCase());
      if (distance > 0 && distance < bestDistance) {
        bestDistance = distance;
        best = candidate;
      }
    }
    return best;
  }

  function openCoverage() {
    showCoverage = true;
  }

  function closeCoverage() {
    showCoverage = false;
    showIgnoredTags = false;
    containerEl?.focus();
  }

  function openUntaggedTransactions() {
    closeCoverage();
    sdk.openView("transactions", { filterMode: "untagged" });
  }

  async function addIgnoredTag(tag: string) {
    try {
      await budgetDb.ignoreTag(sdk, tag);
      await loadCoverage();
      sdk.toast.success(`Ignoring "${tag}"`);
    } catch (e) {
      sdk.toast.error(`Could not ignore "${tag}"`);
    }
  }

  async function removeIgnoredTag(tag: string) {
    try {
      await budgetDb.unignoreTag(sdk, tag);
      await loadCoverage();
    } catch (e) {
      sdk.toast.error(`Could not un-ignore "${tag}"`);
    }
  }

  // Load trends for a single category (on-demand when selected)
  async function loadCategoryTrend(cat: BudgetCategory) {
    if (!cat) {
      categoryTrend = [];
      return;
    }
    const accountFilter = buildAccountFilterWithParams();
    const tagCondition = buildTagConditionWithParams(cat.tags, cat.require_all);
    const amountCondition = cat.amount_sign === "positive" ? "AND amount > 0" : cat.amount_sign === "negative" ? "AND amount < 0" : "";

    const sumExpr = cat.type === "expense" ? "-SUM(amount)" : "SUM(amount)";
    const sql = `SELECT strftime('%Y-%m', transaction_date) as month, COALESCE(${sumExpr}, 0) as total
      FROM transactions
      WHERE ${tagCondition.sql} ${amountCondition} ${accountFilter.sql}
      GROUP BY month`;
    const params = [...tagCondition.params, ...accountFilter.params];

    try {
      const [result, [first]] = await Promise.all([
        sdk.query<unknown[]>(sql, params),
        sdk.query<unknown[]>("SELECT strftime('%Y-%m', MIN(transaction_date)) FROM transactions"),
      ]);
      const spent = new Map(result.map(row => [row[0] as string, row[1] as number]));
      // A month in which nothing was spent counts too, but not those from before there was any data.
      const months = [getCurrentMonth()];
      while (months.length < 6) months.unshift(budgetDb.getPreviousMonth(months[0]));
      categoryTrend = spent.size === 0 ? [] : months
        .filter(month => month >= (first?.[0] as string))
        .map(month => ({ month, actual: spent.get(month) ?? 0 }));
    } catch {
      categoryTrend = [];
    }
  }

  let initialLoadComplete = false;

  async function loadAll() {
    isLoading = !initialLoadComplete; // Later, what's there stays until there's something new
    error = null;
    try {
      const result = await sdk.query<unknown[]>(`SELECT DISTINCT strftime('%Y-%m', transaction_date) as month FROM transactions ORDER BY month DESC`);
      const transactionMonths = result.map(r => r[0] as string);
      const now = new Date();
      const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      const nextMonthStr = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, '0')}`;
      const allMonths = new Set([nextMonthStr, currentMonth, ...transactionMonths]);
      availableMonths = Array.from(allMonths).sort().reverse();
      // After a sync, stay in the month somebody is looking at.
      const targetMonth = selectedMonth && availableMonths.includes(selectedMonth) ? selectedMonth : currentMonth;
      await Promise.all([loadAllTags(), loadAllAccounts(), findCurrencies()]);
      selectedMonth = targetMonth;
      await loadCategories();
      await calculateActuals();
      initialLoadComplete = true;
    } catch (e) {
      error = e instanceof Error ? e.message : "Failed to load budget data";
    } finally {
      isLoading = false;
    }
  }

  async function loadTransactionsForCategory(cat: BudgetActual) {
    drillDownCategory = cat;
    drillDownLoading = true;
    showTransactions = true;
    const category = categories.find(c => c.id === cat.id);
    if (!category) { drillDownLoading = false; return; }
    const accountFilter = buildAccountFilterWithParams();
    const tagCondition = buildTagConditionWithParams(category.tags, category.require_all);
    const amountCondition = category.amount_sign === "positive" ? "AND amount > 0" : category.amount_sign === "negative" ? "AND amount < 0" : "";
    try {
      const sql = `SELECT transaction_id, transaction_date, description, amount, tags, account_name
        FROM transactions
        WHERE strftime('%Y-%m', transaction_date) = ?
        AND ${tagCondition.sql} ${amountCondition} ${accountFilter.sql}
        ORDER BY transaction_date DESC`;
      const params = [selectedMonth, ...tagCondition.params, ...accountFilter.params];
      const result = await sdk.query<unknown[]>(sql, params);
      drillDownTransactions = result.map(row => ({ transaction_id: row[0] as string, transaction_date: row[1] as string, description: row[2] as string, amount: row[3] as number, tags: (row[4] as string[]) || [], account_name: row[5] as string }));
    } catch {
      drillDownTransactions = [];
    } finally {
      drillDownLoading = false;
    }
  }

  function closeDrillDown() {
    showTransactions = false;
    drillDownCategory = null;
    drillDownTransactions = [];
    containerEl?.focus();
  }

  function handleModalEdit() {
    const cat = categories.find(c => c.id === drillDownCategory?.id);
    closeDrillDown();
    if (cat) startEditCategory(cat);
  }

  function handleModalDelete() {
    const cat = categories.find(c => c.id === drillDownCategory?.id);
    closeDrillDown();
    if (cat) deletingCategory = cat;
  }

  function startAddCategory(type: BudgetType) {
    editingCategory = null;
    editorForm = { type, category: "", expected: 0, tags: "", require_all: false, amount_sign: null };
    isEditing = true;
  }

  function startEditCategory(cat: BudgetCategory) {
    editingCategory = cat;
    editorForm = { type: cat.type, category: cat.category, expected: cat.expected, tags: cat.tags.join(", "), require_all: cat.require_all, amount_sign: cat.amount_sign };
    isEditing = true;
  }

  function cancelEdit() {
    isEditing = false;
    editingCategory = null;
    containerEl?.focus();
  }

  async function saveCategory() {
    const tags = editorForm.tags.split(",").map(t => t.trim()).filter(t => t);
    if (!editorForm.category.trim() || tags.length === 0 || !selectedMonth) return;
    const categoryId = editingCategory?.id ?? crypto.randomUUID();
    const newCategory: BudgetCategory = { id: categoryId, type: editorForm.type, category: editorForm.category.trim(), expected: editorForm.expected, tags, require_all: editorForm.require_all, amount_sign: editorForm.amount_sign };
    let updatedCategories: BudgetCategory[];
    if (editingCategory) {
      const editId = editingCategory.id;
      updatedCategories = categories.map(c => c.id === editId ? newCategory : c);
    } else {
      updatedCategories = [...categories, newCategory];
    }
    const month = selectedMonth;
    const renamedFrom = editingCategory && editingCategory.category !== newCategory.category ? editingCategory.category : null;
    await budgetDb.saveAllCategories(sdk, month, updatedCategories, ownCurrency);
    if (renamedFrom && !updatedCategories.some(c => c.category === renamedFrom)) {
      await budgetDb.renameInRollovers(sdk, month, renamedFrom, newCategory.category, ownCurrency);
    }
    cancelEdit();
    await loadCategories();
    await calculateActuals();
  }

  let deletingCategory = $state<BudgetCategory | null>(null);

  async function deleteCategory(cat: BudgetCategory) {
    deletingCategory = null;
    containerEl?.focus();
    if (!selectedMonth) return;
    const updatedCategories = categories.filter(c => c.id !== cat.id);
    await budgetDb.saveAllCategories(sdk, selectedMonth, updatedCategories, ownCurrency);
    await loadCategories();
    await calculateActuals();
  }

  function formatCurrency(amount: number): string {
    return sdk.currency.format(amount, currency);
  }

  function formatCurrencyCents(amount: number): string {
    return sdk.currency.format(amount, currency);
  }

  function roundToCents(amount: number): number {
    const rounded = Math.round(amount * 100) / 100;
    return rounded === 0 ? 0 : rounded; // avoid -0
  }

  function formatAmount(amount: number): string {
    return sdk.currency.formatAmount(Math.abs(amount));
  }

  function formatMonth(monthStr: string): string {
    if (!monthStr) return "";
    const [year, month] = monthStr.split("-");
    const date = new Date(parseInt(year), parseInt(month) - 1, 1);
    return date.toLocaleDateString("en-US", { month: "short", year: "numeric" });
  }

  function formatMonthShort(monthStr: string): string {
    if (!monthStr) return "";
    const [year, month] = monthStr.split("-");
    const date = new Date(parseInt(year), parseInt(month) - 1, 1);
    return date.toLocaleDateString("en-US", { month: "short" });
  }

  function getStatusColor(actual: BudgetActual): string {
    if (actual.type === "income") return actual.percentUsed >= 100 ? "var(--accent-success, #22c55e)" : "var(--text-muted)";
    // Like the balance: with what came from last month
    const left = roundToCents(getCategoryIncomingRollover(actual.category) + actual.variance);
    if (left < 0) return "var(--accent-danger, #ef4444)";
    // Almost used up, and the month goes on. A bill that was paid as planned is fine.
    if (left > 0 && actual.percentUsed > 90 && monthPacing.isCurrentMonth) return "var(--accent-warning, #f59e0b)";
    return "var(--accent-success, #22c55e)";
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (isEditing || showTransactions || showCoverage || showTransferModal || showRolloversModal || showResetModal || deletingCategory) return;
    if ((e.metaKey || e.ctrlKey) && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      moveCategory(e.key === "ArrowUp" ? "up" : "down");
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return; // Those belong to the app
    if ((e.target as HTMLElement).matches(e.key === "Enter" ? "button, select" : "select")) return;
    switch(e.key) {
      case "j":
      case "ArrowDown":
        e.preventDefault();
        if (cursorIndex < allActuals.length - 1) cursorIndex++;
        scrollToCursor();
        break;
      case "k":
      case "ArrowUp":
        e.preventDefault();
        if (cursorIndex > 0) cursorIndex--;
        scrollToCursor();
        break;
      case "Enter":
        e.preventDefault();
        if (currentActual) loadTransactionsForCategory(currentActual);
        break;
      case "e":
        e.preventDefault();
        if (currentCategory) startEditCategory(currentCategory);
        break;
      case "d":
        e.preventDefault();
        if (currentCategory) deletingCategory = currentCategory;
        break;
      case "a":
        e.preventDefault();
        startAddCategory("expense");
        break;
      case "h":
      case "ArrowLeft":
        e.preventDefault();
        cycleMonth(1);
        break;
      case "l":
      case "ArrowRight":
        e.preventDefault();
        cycleMonth(-1);
        break;
      case "g":
        e.preventDefault();
        cursorIndex = 0;
        scrollToCursor();
        break;
      case "G":
        e.preventDefault();
        cursorIndex = allActuals.length - 1;
        scrollToCursor();
        break;
      case "t":
        e.preventDefault();
        goToCurrentMonth();
        break;
    }
  }

  function cycleMonth(delta: number) {
    const idx = availableMonths.indexOf(selectedMonth);
    const newIdx = idx + delta;
    if (newIdx >= 0 && newIdx < availableMonths.length) {
      selectedMonth = availableMonths[newIdx];
    }
  }

  function goToCurrentMonth() {
    selectedMonth = getCurrentMonth();
  }

  function getNextMonth(month: string): string {
    const [year, m] = month.split("-").map(Number);
    const nextDate = new Date(year, m, 1);
    return `${nextDate.getFullYear()}-${String(nextDate.getMonth() + 1).padStart(2, '0')}`;
  }

  function getPrevMonth(month: string): string {
    const [year, m] = month.split("-").map(Number);
    const prevDate = new Date(year, m - 2, 1);
    return `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;
  }

  function generateTransferId(): string {
    return `transfer-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
  }

  function openTransferModal(actual: BudgetActual, e: MouseEvent) {
    e.stopPropagation();
    transferSourceCategory = actual.category;
    const incomingRollover = incomingTransfers
      .filter(t => t.toCategory === actual.category)
      .reduce((sum, t) => sum + t.amount, 0);
    const effectiveVariance = roundToCents(actual.variance + incomingRollover);
    transferSourceVariance = effectiveVariance;
    transferStorageMonth = selectedMonth;
    transferTargetCategory = "";
    isEditingIncoming = false;
    isEditingTransfers = false;
    const existingTransfers = outgoingTransfers.filter(t => t.fromCategory === actual.category);
    if (existingTransfers.length > 0) {
      isEditingTransfers = true;
      transferRows = existingTransfers.map(t => ({
        id: t.id,
        toCategory: t.toCategory,
        amount: roundToCents(t.amount),
      }));
    } else {
      transferRows = [{
        id: generateTransferId(),
        toCategory: actual.category,
        amount: effectiveVariance,
      }];
    }
    showTransferModal = true;
  }

  function openEditIncomingTransfers(categoryName: string, e: MouseEvent) {
    e.stopPropagation();
    const transfers = incomingTransfers.filter(t => t.toCategory === categoryName);
    if (transfers.length === 0) return;
    const sourceCategories = [...new Set(transfers.map(t => t.fromCategory))];
    transferSourceCategory = sourceCategories[0];
    transferSourceVariance = 0;
    transferStorageMonth = getPrevMonth(selectedMonth);
    transferTargetCategory = categoryName;
    isEditingIncoming = true;
    isEditingTransfers = true;
    transferRows = transfers.map(t => ({
      id: t.id,
      toCategory: t.toCategory,
      amount: roundToCents(t.amount),
    }));
    showTransferModal = true;
  }

  function closeTransferModal() {
    showTransferModal = false;
    transferSourceCategory = "";
    transferSourceVariance = 0;
    transferStorageMonth = "";
    transferTargetCategory = "";
    isEditingIncoming = false;
    transferRows = [];
    isEditingTransfers = false;
    containerEl?.focus();
  }

  function addTransferRow() {
    transferRows = [...transferRows, {
      id: generateTransferId(),
      toCategory: transferSourceCategory,
      amount: 0,
    }];
  }

  function removeTransferRow(id: string) {
    transferRows = transferRows.filter(r => r.id !== id);
  }

  let availableTransferCategories = $derived(budgetActuals.map(a => a.category));
  let totalAllocated = $derived(transferRows.reduce((sum, r) => sum + (r.amount || 0), 0));
  let remainingToAllocate = $derived(transferSourceVariance - totalAllocated);

  async function saveTransfers() {
    if (!transferSourceCategory || !transferStorageMonth) return;
    const toMonth = getNextMonth(transferStorageMonth);
    const existingRollovers = await budgetDb.loadOutgoingRollovers(sdk, transferStorageMonth, ownCurrency);
    const otherRollovers = existingRollovers.filter(t => t.fromCategory !== transferSourceCategory);
    const newRollovers: Transfer[] = transferRows
      .filter(r => r.amount !== 0)
      .map(r => ({
        id: r.id,
        fromCategory: transferSourceCategory,
        toCategory: r.toCategory,
        amount: roundToCents(r.amount),
      }));
    const allRollovers = [...otherRollovers, ...newRollovers];
    await budgetDb.saveMonthRollovers(sdk, transferStorageMonth, toMonth, allRollovers, ownCurrency);
    await loadCategories();
    closeTransferModal();
  }

  async function removeAllTransfers() {
    if (!transferStorageMonth) return;
    const existingRollovers = await budgetDb.loadOutgoingRollovers(sdk, transferStorageMonth, ownCurrency);
    const toMonth = getNextMonth(transferStorageMonth);
    let remainingRollovers: Transfer[];
    if (isEditingIncoming) {
      if (!transferTargetCategory) return;
      remainingRollovers = existingRollovers.filter(t => t.toCategory !== transferTargetCategory);
    } else {
      if (!transferSourceCategory) return;
      remainingRollovers = existingRollovers.filter(t => t.fromCategory !== transferSourceCategory);
    }
    await budgetDb.saveMonthRollovers(sdk, transferStorageMonth, toMonth, remainingRollovers, ownCurrency);
    await loadCategories();
    closeTransferModal();
  }

  function scrollToCursor() {
    setTimeout(() => {
      document.querySelector(`[data-index="${cursorIndex}"]`)?.scrollIntoView({ block: "nearest" });
    }, 0);
  }

  function handleRowClick(index: number) {
    cursorIndex = index;
    containerEl?.focus();
  }

  function handleRowDoubleClick(index: number) {
    const actual = index < incomeActuals.length
      ? incomeActuals[index]
      : budgetActuals[index - incomeActuals.length];
    if (actual) {
      loadTransactionsForCategory(actual);
    }
  }

  async function moveCategory(direction: "up" | "down") {
    if (!currentCategory) return;
    const type = currentCategory.type;
    const typeCats = [...categories.filter(c => c.type === type)];
    const currentIndex = typeCats.findIndex(c => c.id === currentCategory.id);
    if (currentIndex === -1) return;
    const newIndex = direction === "up" ? currentIndex - 1 : currentIndex + 1;
    if (newIndex < 0 || newIndex >= typeCats.length) return;
    [typeCats[currentIndex], typeCats[newIndex]] = [typeCats[newIndex], typeCats[currentIndex]];
    const incomeCats = type === "income" ? typeCats : categories.filter(c => c.type === "income");
    const expenseCats = type === "expense" ? typeCats : categories.filter(c => c.type === "expense");
    const newCategories = [...incomeCats, ...expenseCats];
    if (!selectedMonth) return;
    await budgetDb.saveAllCategories(sdk, selectedMonth, newCategories, ownCurrency);
    categories = newCategories;
    await calculateActuals();
    cursorIndex = cursorIndex + (direction === "up" ? -1 : 1);
  }

  function selectTag(tag: string) {
    const parts = editorForm.tags.split(",").map(t => t.trim());
    parts[parts.length - 1] = tag;
    editorForm.tags = parts.join(", ") + ", ";
    tagAutocompleteIndex = -1;
  }

  function handleTagInputKeyDown(e: KeyboardEvent) {
    if (tagSuggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        tagAutocompleteIndex = Math.min(tagAutocompleteIndex + 1, tagSuggestions.length - 1);
        return;
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        tagAutocompleteIndex = Math.max(tagAutocompleteIndex - 1, -1);
        return;
      } else if (e.key === "Enter" && tagAutocompleteIndex >= 0) {
        e.preventDefault();
        e.stopPropagation();
        selectTag(tagSuggestions[tagAutocompleteIndex]);
        return;
      } else if (e.key === "Tab" && tagSuggestions.length > 0) {
        e.preventDefault();
        selectTag(tagSuggestions[0]);
        return;
      }
    }
  }

  // Reset autocomplete when tags change
  $effect(() => {
    editorForm.tags;
    tagAutocompleteIndex = -1;
  });

  $effect(() => {
    if (selectedMonth && initialLoadComplete) {
      isLoading = true;
      loadCategories()
        .then(() => calculateActuals())
        .finally(() => { isLoading = false; });
    }
  });

  // Load trends on-demand when category selection changes
  $effect(() => {
    if (currentCategory) {
      loadCategoryTrend(currentCategory);
    } else {
      categoryTrend = [];
    }
  });

  let unsubscribeRefresh: (() => void) | null = null;

  onMount(async () => {
    // Tables are created by migrations in index.ts - just load data
    await loadAll();
    containerEl?.focus();
    unsubscribeRefresh = sdk.onDataRefresh(() => {
      loadAll();
    });
  });

  onDestroy(() => {
    unsubscribeRefresh?.();
  });
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="budget-view" bind:this={containerEl} tabindex="0" onkeydown={handleKeyDown} role="application">
  <!-- Header -->
  <div class="header">
    <div class="title-row">
      <h1 class="title">Budget</h1>
      <div class="month-nav">
        <button class="nav-btn" onclick={() => cycleMonth(1)} disabled={availableMonths.indexOf(selectedMonth) === availableMonths.length - 1}>&#8592;</button>
        <span class="current-month">{formatMonth(selectedMonth)}</span>
        <button class="nav-btn" onclick={() => cycleMonth(-1)} disabled={availableMonths.indexOf(selectedMonth) === 0}>&#8594;</button>
        <button class="this-month-btn" onclick={goToCurrentMonth} title="Jump to current month" disabled={isCurrentMonth}>This Month</button>
        <button class="reset-btn" onclick={openResetModal} title="Reset or delete this month's budget" disabled={showCopyFromPrevious}>Reset</button>
      </div>
      <CurrencyTabs {currencies} current={currency} onchoose={chooseCurrency} />
    </div>
  </div>

  {#if error}
    <div class="error-bar">{error}</div>
  {/if}

  <div class="main-content">
    <!-- Category list -->
    <div class="list-container">
      {#if isLoading}
        <div class="empty-state">Loading...</div>
      {:else if showCopyFromPrevious}
        <div class="copy-from-previous">
          <div class="copy-prompt">
            <p>No budget configured for <strong>{formatMonth(selectedMonth)}</strong></p>
            {#if monthsWithData.filter(m => m !== selectedMonth).length > 0}
              <p class="copy-hint">Copy categories from an existing month?</p>
            {:else}
              <p class="copy-hint">Start with default categories?</p>
            {/if}
          </div>
          <div class="copy-actions">
            {#if monthsWithData.filter(m => m !== selectedMonth).length > 0}
              <div class="copy-select-row">
                <select class="copy-month-select" bind:value={copySourceMonth}>
                  {#each monthsWithData.filter(m => m !== selectedMonth) as month}
                    <option value={month}>{formatMonth(month)}</option>
                  {/each}
                </select>
                <button class="btn primary" onclick={copyFromSourceMonth} disabled={!copySourceMonth}>Copy</button>
              </div>
            {/if}
            <button class="btn secondary" onclick={startFresh}>Start fresh</button>
          </div>
        </div>
      {:else if allActuals.length === 0}
        <div class="empty-state">
          <div class="empty-title">No budget categories</div>
          <div class="empty-message">Create categories to start tracking your spending.</div>
          <div class="empty-actions">
            <button class="btn primary" onclick={() => startAddCategory("expense")}>Add Category</button>
          </div>
          <div class="empty-hint">or press <kbd>a</kbd></div>
        </div>
      {:else}
        <!-- Summary Metrics -->
        <div class="summary-metrics">
          <div class="metric-card">
            <div class="metric-label">Planned</div>
            <div class="metric-value">{formatCurrency(budgetSummary.expected)}</div>
          </div>
          <div class="metric-card">
            <div class="metric-label">Actual</div>
            <div class="metric-value">{formatCurrency(budgetSummary.actual)}</div>
            <div class="metric-sub">{monthPacing.spentPercent}% of plan</div>
          </div>
          <div class="metric-card">
            <div class="metric-label">Balance</div>
            <div class="metric-value" class:positive={leftOver >= 0} class:negative={leftOver < 0}>{formatCurrency(leftOver)}</div>
            <div class="metric-sub">income + expenses</div>
          </div>
          <div class="metric-card">
            <div class="metric-label">Progress</div>
            <div class="metric-value">
              {#if monthPacing.isCurrentMonth}
                {monthPacing.daysRemaining} day{monthPacing.daysRemaining === 1 ? '' : 's'} left
              {:else if monthPacing.isPastMonth}
                Complete
              {:else}
                Not started
              {/if}
            </div>
            {#if monthPacing.isCurrentMonth}
              <div class="metric-sub">{monthPacing.monthElapsedPercent}% of month elapsed</div>
            {/if}
          </div>
        </div>

        {#if coverageTotal > 0}
          <button class="coverage-line" onclick={openCoverage} title="Transactions that matched more than one budget category, or none">
            <span class="coverage-warn">&#9888;</span>
            <span class="coverage-line-text">{coverageSummary}</span>
          </button>
        {/if}

        <div class="rollover-summary-line">
          <span class="rollover-summary-text">
            Rollovers to {formatMonthShort(getNextMonth(selectedMonth))}:
            {#if rolloverSummary.count > 0}
              {rolloverSummary.count} categor{rolloverSummary.count === 1 ? 'y' : 'ies'}, {formatCurrency(rolloverSummary.total)} total
            {:else}
              none configured
            {/if}
          </span>
          <button class="tl-btn tl-btn-secondary rollover-edit-btn" onclick={openRolloversModal}>Edit</button>
        </div>

        <!-- Income Section -->
        <table class="budget-table">
          <colgroup>
            <col style="width: 210px" />
            <col style="width: 120px" />
            <col style="width: 120px" />
            <col />
            <col style="width: 140px" />
            <col style="width: 140px" />
          </colgroup>
          <thead>
            <tr class="income-header">
              <th>INCOME</th>
              <th style="text-align: right">Planned</th>
              <th style="text-align: right">Actual</th>
              <th></th>
              <th style="text-align: right">From {formatMonthShort(getPrevMonth(selectedMonth))}</th>
              <th style="text-align: right">Balance</th>
            </tr>
          </thead>
          <tbody>
            {#each incomeActuals as actual, i}
              {@const globalIndex = i}
              {@const incomingRollover = getCategoryIncomingRollover(actual.category)}
              {@const balance = roundToCents(incomingRollover + actual.variance)}
              <tr
                class:selected={cursorIndex === globalIndex}
                data-index={globalIndex}
                onclick={() => handleRowClick(globalIndex)}
                ondblclick={() => handleRowDoubleClick(globalIndex)}
                oncontextmenu={(e) => handleContextMenu(actual, e)}
                onkeydown={(e) => e.key === 'Enter' && handleRowDoubleClick(globalIndex)}
                role="option"
                aria-selected={cursorIndex === globalIndex}
                tabindex={cursorIndex === globalIndex ? 0 : -1}
              >
                <td class="row-name">{actual.category}</td>
                <td class="col-number col-muted">{formatCurrency(actual.expected)}</td>
                <td class="col-number">{formatCurrency(actual.actual)}</td>
                <td class="row-bar"><div class="bar-bg"><div class="bar-fill" style="width: {Math.min(actual.percentUsed, 100)}%; background: {actual.percentUsed >= 100 ? 'var(--accent-success, #22c55e)' : 'var(--accent-primary)'}"></div></div></td>
                <td class="col-number col-rollover">
                  {#if incomingRollover !== 0}
                    <span class:positive={incomingRollover > 0} class:negative={incomingRollover < 0}>{formatCurrency(incomingRollover)}</span>
                  {/if}
                </td>
                <td class="col-number" class:positive={balance >= 0} class:negative={balance < 0}>{formatCurrency(balance)}</td>
              </tr>
            {/each}
            <tr class="summary-row">
              <td></td>
              <td class="col-number col-muted">{formatCurrency(incomeSummary.expected)}</td>
              <td class="col-number">{formatCurrency(incomeSummary.actual)}</td>
              <td></td>
              <td></td>
              <td class="col-number" class:positive={incomeSummary.balance >= 0} class:negative={incomeSummary.balance < 0}>{formatCurrency(incomeSummary.balance)}</td>
            </tr>
            <tr class="add-row-tr"><td colspan="6"><button class="add-row" onclick={() => startAddCategory("income")}>+ Add income</button></td></tr>
          </tbody>
        </table>

        <!-- Budget Section -->
        <table class="budget-table">
          <colgroup>
            <col style="width: 210px" />
            <col style="width: 120px" />
            <col style="width: 120px" />
            <col />
            <col style="width: 140px" />
            <col style="width: 140px" />
          </colgroup>
          <thead>
            <tr class="budget-header">
              <th>BUDGET</th>
              <th style="text-align: right">Planned</th>
              <th style="text-align: right">Actual</th>
              <th></th>
              <th style="text-align: right">From {formatMonthShort(getPrevMonth(selectedMonth))}</th>
              <th style="text-align: right">Balance</th>
            </tr>
          </thead>
          <tbody>
            {#each budgetActuals as actual, i}
              {@const globalIndex = incomeActuals.length + i}
              {@const incomingRollover = getCategoryIncomingRollover(actual.category)}
              {@const balance = roundToCents(incomingRollover + actual.variance)}
              <tr
                class:selected={cursorIndex === globalIndex}
                data-index={globalIndex}
                onclick={() => handleRowClick(globalIndex)}
                ondblclick={() => handleRowDoubleClick(globalIndex)}
                oncontextmenu={(e) => handleContextMenu(actual, e)}
                onkeydown={(e) => e.key === 'Enter' && handleRowDoubleClick(globalIndex)}
                role="option"
                aria-selected={cursorIndex === globalIndex}
                tabindex={cursorIndex === globalIndex ? 0 : -1}
              >
                <td class="row-name">{actual.category}</td>
                <td class="col-number col-muted">{formatCurrency(actual.expected)}</td>
                <td class="col-number" style="color: {getStatusColor(actual)}">{formatCurrency(actual.actual)}</td>
                <td class="row-bar"><div class="bar-bg"><div class="bar-fill" style="width: {Math.min(actual.percentUsed, 100)}%; background: {getStatusColor(actual)}"></div></div></td>
                <td class="col-number col-rollover">
                  {#if incomingRollover !== 0}
                    <span class:positive={incomingRollover > 0} class:negative={incomingRollover < 0}>{formatCurrency(incomingRollover)}</span>
                  {/if}
                </td>
                <td class="col-number" class:positive={balance >= 0} class:negative={balance < 0}>{formatCurrency(balance)}</td>
              </tr>
            {/each}
            <tr class="summary-row">
              <td></td>
              <td class="col-number col-muted">{formatCurrency(budgetSummary.expected)}</td>
              <td class="col-number">{formatCurrency(budgetSummary.actual)}</td>
              <td></td>
              <td></td>
              <td class="col-number" class:positive={budgetSummary.balance >= 0} class:negative={budgetSummary.balance < 0}>{formatCurrency(budgetSummary.balance)}</td>
            </tr>
            <tr class="add-row-tr"><td colspan="6"><button class="add-row" onclick={() => startAddCategory("expense")}>+ Add category</button></td></tr>
          </tbody>
        </table>
      {/if}
    </div>

    <!-- Sidebar -->
    <div class="sidebar">
      {#if currentActual && currentCategory}
        <div class="sidebar-section">
          <div class="sidebar-title">Selected</div>
          <div class="detail-name">{currentActual.category}</div>
          <div class="detail-type">{currentActual.type}</div>
        </div>

        <div class="sidebar-section">
          <div class="sidebar-title">Tags</div>
          <div class="tag-list">
            {#each currentCategory.tags as tag}
              <span class="tag">{tag}</span>
            {/each}
          </div>
          {#if currentCategory.require_all}
            <div class="tag-mode">Requires ALL tags</div>
          {/if}
        </div>

        {@const sidebarBalance = roundToCents(currentIncomingNet + currentActual.variance)}
        <div class="sidebar-section">
          <div class="sidebar-title">Balance</div>
          <div class="detail-row">
            <span>Planned:</span>
            <span class="mono">{formatCurrency(currentActual.expected)}</span>
          </div>
          <div class="detail-row">
            <span>Actual:</span>
            <span class="mono">{formatCurrency(currentActual.actual)}</span>
          </div>
          <div class="detail-row detail-separator"></div>
          <div class="detail-row detail-remaining">
            <span>Balance:</span>
            <span class="mono" class:positive={sidebarBalance >= 0} class:negative={sidebarBalance < 0}>{formatCurrency(sidebarBalance)}</span>
          </div>
          {#if currentIncomingNet !== 0}
            <div class="detail-row detail-breakdown">
              <span>{formatCurrency(currentActual.variance)} variance + {formatCurrency(currentIncomingNet)} rollover</span>
            </div>
          {/if}
        </div>

        {#if currentIncomingTransfers.length > 0 || currentOutgoingTransfers.length > 0}
          <div class="sidebar-section">
            <div class="sidebar-title">Rollovers</div>
            {#if currentIncomingTransfers.length > 0}
              <div class="transfer-group incoming">
                <div class="transfer-group-label">Incoming</div>
                {#each currentIncomingTransfers as transfer}
                  <div class="transfer-detail">
                    <span class="transfer-from">from {transfer.fromCategory}</span>
                    <span class="transfer-amount" class:positive={transfer.amount >= 0} class:negative={transfer.amount < 0}>
                      {transfer.amount >= 0 ? '+' : ''}{formatCurrency(transfer.amount)}
                    </span>
                  </div>
                {/each}
                {#if currentIncomingTransfers.length > 1}
                  <div class="transfer-total">
                    <span>Total:</span>
                    <span class="transfer-amount" class:positive={currentIncomingNet >= 0} class:negative={currentIncomingNet < 0}>
                      {currentIncomingNet >= 0 ? '+' : ''}{formatCurrency(currentIncomingNet)}
                    </span>
                  </div>
                {/if}
              </div>
            {/if}
            {#if currentOutgoingTransfers.length > 0}
              <div class="transfer-group outgoing">
                <div class="transfer-group-label">To {formatMonth(getNextMonth(selectedMonth))}</div>
                {#each currentOutgoingTransfers as transfer}
                  <div class="transfer-detail">
                    <span class="transfer-to">&#8594; {transfer.toCategory}</span>
                    <span class="transfer-amount" class:positive={transfer.amount >= 0} class:negative={transfer.amount < 0}>
                      {transfer.amount >= 0 ? '+' : ''}{formatCurrency(transfer.amount)}
                    </span>
                  </div>
                {/each}
                {#if currentOutgoingTransfers.length > 1}
                  <div class="transfer-total">
                    <span>Total:</span>
                    <span class="transfer-amount" class:positive={currentOutgoingNet >= 0} class:negative={currentOutgoingNet < 0}>
                      {currentOutgoingNet >= 0 ? '+' : ''}{formatCurrency(currentOutgoingNet)}
                    </span>
                  </div>
                {/if}
              </div>
            {/if}
          </div>
        {/if}

        <div class="sidebar-section">
          <div class="sidebar-title">6-Month Trend</div>
          {#if categoryTrend.length === 0}
            <div class="trend-empty">No history</div>
          {:else}
            {@const maxActual = Math.max(...categoryTrend.map(t => t.actual), 1)}
            {@const over = categoryTrend.filter(t => t.month < getCurrentMonth())}
            <div class="trend-chart">
              {#each categoryTrend as trend}
                <div class="trend-row">
                  <span class="trend-month">{formatMonthShort(trend.month)}</span>
                  <div class="trend-bar-container">
                    <div class="trend-bar" style="width: {Math.max(0, trend.actual / maxActual) * 100}%"></div>
                  </div>
                  <span class="trend-amount">{formatCurrency(trend.actual)}</span>
                </div>
              {/each}
            </div>
            {#if over.length > 0}
              <div class="trend-avg" title="Without the month that isn't over yet">Avg: {formatCurrency(over.reduce((sum, t) => sum + t.actual, 0) / over.length)}</div>
            {/if}
          {/if}
        </div>
      {:else}
        <div class="sidebar-empty">Select a category</div>
      {/if}
    </div>
  </div>

  <!-- Keyboard shortcuts footer -->
  <div class="shortcuts-footer">
    <span class="shortcut"><kbd>j</kbd><kbd>k</kbd> nav</span>
    <span class="shortcut"><kbd>Enter</kbd> view</span>
    <span class="shortcut"><kbd>e</kbd> edit</span>
    <span class="shortcut"><kbd>a</kbd> add</span>
    <span class="shortcut"><kbd>d</kbd> delete</span>
    <span class="shortcut"><kbd>h</kbd><kbd>l</kbd> month</span>
    <span class="shortcut"><kbd>t</kbd> this month</span>
    <span class="shortcut"><kbd>{sdk.modKey}&#8593;</kbd><kbd>{sdk.modKey}&#8595;</kbd> reorder</span>
  </div>

  <!-- Transaction Drill-down Modal -->
  {#if showTransactions && drillDownCategory}
    <div class="modal-overlay" onclick={closeDrillDown} onkeydown={(e) => e.key === "Escape" && closeDrillDown()} role="dialog" aria-modal="true" tabindex="-1">
      <div class="modal" style="width: 500px; max-height: 80vh" onclick={(e) => e.stopPropagation()} role="document">
        <div class="modal-header">
          <span class="modal-title">{drillDownCategory.category} - {formatMonth(selectedMonth)}</span>
          <button class="close-btn" onclick={closeDrillDown} aria-label="Close">&#215;</button>
        </div>
        <div class="modal-body">
          {#if drillDownLoading}
            <div class="modal-loading">Loading...</div>
          {:else if drillDownTransactions.length === 0}
            <div class="modal-empty">No transactions</div>
          {:else}
            <div class="txn-list">
              {#each drillDownTransactions as txn}
                <div class="txn-row">
                  <span class="txn-date">{txn.transaction_date}</span>
                  <span class="txn-desc">{txn.description}</span>
                  <span class="txn-amount" class:negative={txn.amount < 0}>{formatCurrency(txn.amount)}</span>
                </div>
              {/each}
            </div>
            <div class="modal-footer">
              <span>{drillDownTransactions.length} transactions</span>
              <span class="mono">Total: {formatCurrency(roundToCents(drillDownTransactions.reduce((s, t) => s + t.amount, 0) * (drillDownCategory.type === "expense" ? -1 : 1)))}</span>
            </div>
          {/if}
        </div>
        <div class="modal-actions">
          <button class="btn danger" onclick={handleModalDelete}>Delete</button>
          <button class="btn secondary" onclick={handleModalEdit}>Edit</button>
        </div>
      </div>
    </div>
  {/if}

  <!-- Coverage Modal: double counted / unbudgeted / untagged -->
  {#if showCoverage}
    <div class="modal-overlay" onclick={closeCoverage} onkeydown={(e) => e.key === "Escape" && closeCoverage()} role="dialog" aria-modal="true" tabindex="-1">
      <div class="modal" style="width: 620px; max-height: 80vh" onclick={(e) => e.stopPropagation()} role="document">
        <div class="modal-header">
          <span class="modal-title">Coverage &#8212; {formatMonth(selectedMonth)}</span>
          <button class="close-btn" onclick={closeCoverage} aria-label="Close">&#215;</button>
        </div>
        <div class="modal-body">
          <p class="coverage-intro">
            Transactions this month that matched more than one budget category, or none at all.
            Overlap is often deliberate &#8212; an umbrella category sitting on top of specific ones &#8212;
            so read these as questions, not errors.
          </p>

          {#if coverageTotal === 0}
            <div class="modal-empty">Every tagged transaction matched exactly one category.</div>
          {/if}

          {#if doubleCounted.length > 0}
            <div class="coverage-section">
              <div class="coverage-section-header">
                Double counted <span class="coverage-count">{doubleCounted.length}</span>
              </div>
              {#each doubleCounted as txn (txn.transaction_id)}
                <div class="coverage-entry">
                  <div class="txn-row">
                    <span class="txn-date">{txn.transaction_date}</span>
                    <span class="txn-desc">{txn.description}</span>
                    <span class="txn-amount" class:negative={txn.amount < 0}>{formatCurrency(txn.amount)}</span>
                  </div>
                  <div class="coverage-matched">
                    {#each txn.matched_categories as name}
                      <span class="coverage-chip">{name}</span>
                    {/each}
                  </div>
                </div>
              {/each}
            </div>
          {/if}

          {#if unbudgetedGroups.length > 0}
            <div class="coverage-section">
              <div class="coverage-section-header">
                Unbudgeted tags <span class="coverage-count">{unbudgetedGroups.length}</span>
              </div>
              {#each unbudgetedGroups as group (group.tag)}
                {@const hint = similarCategoryTag(group.tag)}
                <div class="tag-group">
                  <div class="tag-group-header">
                    <span class="tag-name">{group.tag}</span>
                    <span class="tag-meta">{group.txns.length} txn{group.txns.length === 1 ? "" : "s"}</span>
                    {#if hint}
                      <span class="tag-hint">similar to &#171;{hint}&#187;</span>
                    {/if}
                    <span class="tag-total">{formatCurrency(group.total)}</span>
                    <button class="btn secondary tag-ignore-btn" onclick={() => addIgnoredTag(group.tag)}>Ignore tag</button>
                  </div>
                  {#each group.txns as txn (txn.transaction_id)}
                    <div class="txn-row">
                      <span class="txn-date">{txn.transaction_date}</span>
                      <span class="txn-desc">{txn.description}</span>
                      <span class="txn-amount" class:negative={txn.amount < 0}>{formatCurrency(txn.amount)}</span>
                    </div>
                  {/each}
                </div>
              {/each}
            </div>
          {/if}

          {#if untaggedRows.length > 0}
            <div class="coverage-section">
              <div class="coverage-section-header">
                Untagged <span class="coverage-count">{untaggedRows.length}</span>
                <button class="coverage-link" onclick={openUntaggedTransactions} title="Open Transactions filtered to untagged">
                  Tag them &#8594;
                </button>
              </div>
              {#each untaggedRows as txn (txn.transaction_id)}
                <div class="txn-row">
                  <span class="txn-date">{txn.transaction_date}</span>
                  <span class="txn-desc">{txn.description}</span>
                  <span class="txn-amount" class:negative={txn.amount < 0}>{formatCurrency(txn.amount)}</span>
                </div>
              {/each}
            </div>
          {/if}
        </div>
        <div class="coverage-ignored">
          <button class="ignored-toggle" onclick={() => (showIgnoredTags = !showIgnoredTags)}>
            {showIgnoredTags ? "\u25be" : "\u25b8"} Ignored tags ({ignoredTags.length})
          </button>
          {#if showIgnoredTags}
            {#if ignoredTags.length === 0}
              <div class="ignored-empty">No tags ignored yet.</div>
            {:else}
              <div class="ignored-list">
                {#each ignoredTags as tag (tag)}
                  <span class="ignored-chip">
                    {tag}
                    <button class="ignored-undo" onclick={() => removeIgnoredTag(tag)} title="Stop ignoring this tag">&#215;</button>
                  </span>
                {/each}
              </div>
            {/if}
          {/if}
        </div>
      </div>
    </div>
  {/if}

  <!-- Edit Category Modal -->
  {#if isEditing}
    <div class="modal-overlay" onclick={cancelEdit} onkeydown={(e) => e.key === "Escape" && cancelEdit()} role="dialog" aria-modal="true" tabindex="-1">
      <div class="modal" style="width: 500px; max-height: 80vh" onclick={(e) => e.stopPropagation()} role="document">
        <div class="modal-header">
          <span class="modal-title">{editingCategory ? 'Edit' : 'Add'} Category</span>
          <button class="close-btn" onclick={cancelEdit} aria-label="Close">&#215;</button>
        </div>
        <div class="modal-body">
          <div class="form">
            <label>Type<select bind:value={editorForm.type}><option value="income">Income</option><option value="expense">Expense</option></select></label>
            <label>Name<input type="text" bind:value={editorForm.category} placeholder="e.g., Groceries" /></label>
            <label>Expected<input type="number" bind:value={editorForm.expected} min="0" step="100" /></label>
            <label>Tags (comma-separated)
              <div class="tag-input-wrapper">
                <input type="text" bind:value={editorForm.tags} onkeydown={handleTagInputKeyDown} placeholder="e.g., groceries, food" autocomplete="off" />
                {#if tagSuggestions.length > 0}
                  <div class="tag-autocomplete-dropdown">
                    {#each tagSuggestions as tag, i}
                      <button type="button" class="autocomplete-item" class:selected={i === tagAutocompleteIndex} onclick={() => selectTag(tag)}>{tag}</button>
                    {/each}
                  </div>
                {/if}
              </div>
            </label>
            <label class="checkbox"><input type="checkbox" bind:checked={editorForm.require_all} /> Require ALL tags</label>
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick={cancelEdit}>Cancel</button>
          <button class="btn primary" onclick={saveCategory}>Save</button>
        </div>
      </div>
    </div>
  {/if}

  <!-- Transfer Modal -->
  {#if showTransferModal}
    <div class="modal-overlay" onclick={closeTransferModal} onkeydown={(e) => e.key === "Escape" && closeTransferModal()} role="dialog" aria-modal="true" tabindex="-1">
      <div class="modal" style="width: 450px; max-height: 80vh" onclick={(e) => e.stopPropagation()} role="document">
        <div class="modal-header">
          <span class="modal-title">Transfer: {formatMonth(transferStorageMonth)} &#8594; {formatMonth(getNextMonth(transferStorageMonth))}</span>
          <button class="close-btn" onclick={closeTransferModal} aria-label="Close">&#215;</button>
        </div>
        <div class="modal-body">
          <div class="transfer-modal-content">
            <div class="transfer-header">
              <span class="transfer-source">From: {transferSourceCategory}</span>
              {#if transferSourceVariance !== 0}
                <span class="transfer-variance" class:positive={transferSourceVariance >= 0} class:negative={transferSourceVariance < 0}>
                  {transferSourceVariance >= 0 ? 'Surplus' : 'Deficit'}: {formatCurrency(Math.abs(transferSourceVariance))}
                </span>
              {/if}
            </div>

            <div class="transfer-rows">
              {#each transferRows as row, i (row.id)}
                <div class="transfer-row">
                  <label class="transfer-to-label">
                    To
                    <select bind:value={row.toCategory}>
                      {#each availableTransferCategories as cat}
                        <option value={cat}>{cat}</option>
                      {/each}
                    </select>
                  </label>
                  <label class="transfer-amount-label">
                    Amount
                    <input type="number" bind:value={row.amount} step="1" />
                  </label>
                  {#if transferRows.length > 1}
                    <button class="transfer-row-delete" onclick={() => removeTransferRow(row.id)} title="Remove">&#215;</button>
                  {/if}
                </div>
              {/each}
            </div>

            <button class="add-transfer-btn" onclick={addTransferRow}>+ Add another transfer</button>

            {#if transferSourceVariance !== 0}
              <div class="transfer-summary">
                <div class="transfer-summary-row">
                  <span>Allocated:</span>
                  <span class="mono">{formatCurrencyCents(totalAllocated)} / {formatCurrencyCents(transferSourceVariance)}</span>
                </div>
                <div class="transfer-summary-row">
                  <span>Remaining:</span>
                  <span class="mono" class:positive={remainingToAllocate >= 0} class:negative={remainingToAllocate < 0}>
                    {formatCurrencyCents(remainingToAllocate)}
                  </span>
                </div>
              </div>
            {/if}
          </div>
        </div>
        <div class="modal-actions">
          {#if isEditingTransfers}
            <button class="btn danger" onclick={removeAllTransfers}>Remove All</button>
          {/if}
          <div style="flex: 1;"></div>
          <button class="btn secondary" onclick={closeTransferModal}>Cancel</button>
          <button class="btn primary" onclick={saveTransfers}>Save</button>
        </div>
      </div>
    </div>
  {/if}

  <!-- Reset Budget Modal -->
  {#if showResetModal}
    <div class="modal-overlay" onclick={closeResetModal} onkeydown={(e) => e.key === "Escape" && closeResetModal()} role="dialog" aria-modal="true" tabindex="-1">
      <div class="modal" style="width: 400px; max-height: 80vh" onclick={(e) => e.stopPropagation()} role="document">
        <div class="modal-header">
          <span class="modal-title">Reset Budget - {formatMonth(selectedMonth)}</span>
          <button class="close-btn" onclick={closeResetModal} aria-label="Close">&#215;</button>
        </div>
        <div class="modal-body">
          <div class="reset-modal-content">
            {#if monthsWithData.filter(m => m !== selectedMonth).length > 0}
              <div class="reset-form-group">
                <span class="reset-label">Copy from another month</span>
                <div class="reset-row">
                  <select bind:value={resetSourceMonth} aria-label="Source month to copy from">
                    {#each monthsWithData.filter(m => m !== selectedMonth) as month}
                      <option value={month}>{formatMonth(month)}</option>
                    {/each}
                  </select>
                  <button class="reset-copy-btn" onclick={resetFromMonth} disabled={!resetSourceMonth}>Copy</button>
                </div>
              </div>

              <div class="reset-divider">
                <span>or</span>
              </div>
            {/if}

            <div class="reset-form-group">
              <span class="reset-label">Delete budget</span>
              <p class="reset-hint">Remove all categories and transfers for this month.</p>
              <button class="reset-delete-btn" onclick={deleteBudget}>Delete Budget</button>
            </div>
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn secondary" onclick={closeResetModal}>Cancel</button>
        </div>
      </div>
    </div>
  {/if}

  {#if contextMenuActual}
    <button class="menu-backdrop" onclick={closeMenu} aria-label="Close menu"></button>
    <div class="context-menu" style="left: {contextMenuPos.x}px; top: {contextMenuPos.y}px" role="menu">
      <button class="menu-item" onclick={() => { if (contextMenuActual) loadTransactionsForCategory(contextMenuActual); closeMenu(); }} role="menuitem">View transactions</button>
      {#if contextMenuActual.type === 'expense'}
        <button class="menu-item" onclick={() => { if (contextMenuActual) openTransferModal(contextMenuActual, new MouseEvent('click')); closeMenu(); }} role="menuitem">Roll over to {formatMonthShort(getNextMonth(selectedMonth))}</button>
      {/if}
      <button class="menu-item" onclick={() => { const cat = categories.find(c => c.id === contextMenuActual?.id); if (cat) startEditCategory(cat); closeMenu(); }} role="menuitem">Edit category</button>
      <button class="menu-item danger" onclick={() => { const cat = categories.find(c => c.id === contextMenuActual?.id); if (cat) deletingCategory = cat; closeMenu(); }} role="menuitem">Delete</button>
    </div>
  {/if}


  {#if deletingCategory}
    {@const cat = deletingCategory}
    <Ask
      title="Delete this category?"
      message={`"${cat.category}" will be gone from ${formatMonth(selectedMonth)}. Other months and your transactions stay as they are.`}
      action="Delete"
      onyes={() => deleteCategory(cat)}
      onno={() => { deletingCategory = null; containerEl?.focus(); }}
    />
  {/if}

  {#if showRolloversModal}
    <div class="modal-overlay" onclick={closeRolloversModal} onkeydown={(e) => e.key === "Escape" && closeRolloversModal()} role="dialog" aria-modal="true" tabindex="-1">
      <div class="modal" style="width: 560px; max-height: 80vh" onclick={(e) => e.stopPropagation()} role="document">
        <div class="modal-header">
          <span class="modal-title">Rollovers: {formatMonthShort(rolloversFromMonth)} &rarr; {formatMonthShort(getNextMonth(rolloversFromMonth))}</span>
          <button class="modal-close" onclick={closeRolloversModal}>&times;</button>
        </div>
        <div class="modal-body">
          <div class="copy-rollover-table-wrap">
            <table class="copy-rollover-table">
              <thead>
                <tr>
                  <th>From</th>
                  <th>To</th>
                  <th style="text-align: right">Balance</th>
                  <th style="text-align: right">Amount</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {#each copyRolloverRows as row, i}
                  <tr>
                    <td>
                      <select class="tl-select copy-rollover-select" bind:value={copyRolloverRows[i].category}>
                        {#each budgetActuals as cat}
                          <option value={cat.category}>{cat.category}</option>
                        {/each}
                      </select>
                    </td>
                    <td>
                      <select class="tl-select copy-rollover-select" bind:value={copyRolloverRows[i].toCategory}>
                        {#each budgetActuals as cat}
                          <option value={cat.category}>{cat.category}</option>
                        {/each}
                      </select>
                    </td>
                    <td class="col-number" class:positive={getCategoryBalance(row.category) > 0} class:negative={getCategoryBalance(row.category) < 0}>{formatCurrency(getCategoryBalance(row.category))}</td>
                    <td class="copy-rollover-input-cell">
                      <input
                        type="number"
                        class="tl-input copy-rollover-input"
                        bind:value={copyRolloverRows[i].rolloverAmount}
                        step="1"
                      />
                    </td>
                    <td class="copy-rollover-remove">
                      <button class="tl-btn tl-btn-icon" onclick={() => removeRolloverRow(i)} title="Remove">&times;</button>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
          <button class="tl-btn tl-btn-text" onclick={addRolloverRow}>+ Add row</button>
        </div>
        <div class="modal-actions rollover-modal-actions">
          <div class="rollover-bulk-actions">
            <button class="tl-btn tl-btn-secondary" onclick={copyRolloverAll}>Roll over all</button>
            <button class="tl-btn tl-btn-secondary" onclick={copyRolloverNone}>Clear all</button>
          </div>
          <div class="rollover-save-actions">
            <button class="tl-btn tl-btn-secondary" onclick={closeRolloversModal}>Cancel</button>
            <button class="tl-btn tl-btn-primary" onclick={saveRolloversFromModal}>Save</button>
          </div>
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  .budget-view {
    height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--bg-primary);
    outline: none;
  }

  .header {
    padding: var(--spacing-md) var(--spacing-lg);
    border-bottom: 1px solid var(--border-primary);
    background: var(--bg-secondary);
  }

  .title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--spacing-md);
  }

  .title {
    font-size: 16px;
    font-weight: 600;
    color: var(--text-primary);
    margin: 0;
  }

  .month-nav {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
  }

  .nav-btn {
    background: var(--bg-tertiary);
    border: 1px solid var(--border-primary);
    color: var(--text-primary);
    padding: 4px 8px;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
  }

  .nav-btn:hover:not(:disabled) { background: var(--bg-primary); }
  .nav-btn:disabled { opacity: 0.3; cursor: default; }

  .this-month-btn, .reset-btn {
    background: var(--bg-tertiary);
    border: 1px solid var(--border-primary);
    color: var(--text-secondary);
    padding: 4px 10px;
    border-radius: 4px;
    cursor: pointer;
    font-size: 11px;
    font-weight: 500;
    margin-left: var(--spacing-sm);
    transition: all 0.15s ease;
  }

  .this-month-btn:hover:not(:disabled), .reset-btn:hover:not(:disabled) {
    background: var(--bg-primary);
    color: var(--text-primary);
  }

  .this-month-btn:disabled, .reset-btn:disabled {
    opacity: 0.3;
    cursor: default;
  }

  .current-month {
    font-family: var(--font-mono);
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
    min-width: 80px;
    text-align: center;
  }

  .error-bar {
    padding: var(--spacing-sm) var(--spacing-lg);
    background: var(--accent-danger);
    color: var(--on-danger, white);
    font-size: 12px;
  }

  .main-content {
    flex: 1;
    display: flex;
    overflow: hidden;
  }

  .list-container {
    flex: 1;
    overflow-y: auto;
    font-family: var(--font-mono);
    font-size: 13px;
  }

  .empty-state {
    padding: var(--spacing-xl);
    text-align: center;
    color: var(--text-muted);
  }

  .empty-title {
    font-size: 16px;
    font-weight: 600;
    color: var(--text-primary);
    margin-bottom: var(--spacing-md);
  }

  .empty-message {
    font-size: 13px;
    margin-bottom: var(--spacing-lg);
  }

  .empty-actions {
    display: flex;
    gap: var(--spacing-md);
    justify-content: center;
    margin-bottom: var(--spacing-md);
  }

  .empty-hint {
    font-size: 12px;
    color: var(--text-muted);
  }

  .empty-state kbd, .shortcuts-footer kbd {
    padding: 2px 6px;
    background: var(--bg-tertiary);
    border: 1px solid var(--border-primary);
    border-radius: 3px;
    font-family: var(--font-mono);
  }

  .btn {
    padding: 8px 16px;
    border-radius: 4px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    border: none;
    transition: opacity 0.15s;
  }

  .btn.primary {
    background: var(--accent-primary);
    color: var(--on-accent, white);
  }

  .btn.secondary {
    background: var(--bg-tertiary);
    color: var(--text-primary);
    border: 1px solid var(--border-primary);
  }

  .btn.danger {
    background: var(--accent-danger, #ef4444);
    color: var(--on-danger, white);
  }

  .btn:hover { opacity: 0.9; }

  .copy-from-previous {
    padding: var(--spacing-xl);
    text-align: center;
    max-width: 480px;
    margin: 0 auto;
  }

  .copy-prompt p {
    margin: 0 0 var(--spacing-sm) 0;
    color: var(--text-primary);
  }

  .copy-prompt .copy-hint {
    color: var(--text-muted);
    font-size: 13px;
    margin-bottom: var(--spacing-lg);
  }

  .copy-actions {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
    align-items: center;
  }

  .copy-rollover-table-wrap {
    max-height: 300px;
    overflow-y: auto;
    margin: var(--spacing-md) 0;
    text-align: left;
  }
  .copy-rollover-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  .copy-rollover-table th {
    text-align: left;
    padding: 4px 8px;
    font-size: 11px;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.5px;
    border-bottom: 1px solid var(--border-primary);
    position: sticky;
    top: 0;
    background: var(--bg-primary);
  }
  .copy-rollover-table td {
    padding: 4px 8px;
    border-bottom: 1px solid var(--border-primary);
    color: var(--text-primary);
    font-size: 13px;
  }
  .copy-rollover-input-cell {
    text-align: right;
  }
  .copy-rollover-select {
    width: 100%;
    font-size: 12px;
    padding: 3px 6px;
  }
  .copy-rollover-input {
    width: 90px;
    text-align: right;
    font-family: var(--font-mono);
    -moz-appearance: textfield;
  }
  .copy-rollover-input::-webkit-inner-spin-button,
  .copy-rollover-input::-webkit-outer-spin-button {
    -webkit-appearance: none;
    margin: 0;
  }
  .rollover-modal-actions {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .rollover-bulk-actions, .rollover-save-actions {
    display: flex;
    gap: var(--spacing-sm);
  }

  .copy-select-row, .reset-row {
    display: flex;
    gap: var(--spacing-sm);
    align-items: center;
  }

  .copy-month-select, .reset-modal-content select {
    padding: 8px;
    background: var(--bg-primary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    color: var(--text-primary);
    font-size: 13px;
    appearance: none;
    -webkit-appearance: none;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='%239ca3af' d='M2 4l4 4 4-4'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 8px center;
    padding-right: 28px;
    cursor: pointer;
  }

  /* Budget table - fully scoped, no SDK overrides needed */
  .budget-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
    font-size: 13px;
  }

  .budget-table th {
    text-align: left;
    padding: 6px 12px;
    font-size: 11px;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.5px;
    border-bottom: 1px solid var(--border-primary);
    white-space: nowrap;
    background: var(--bg-tertiary);
  }

  .budget-table td {
    padding: 6px 12px;
    border-bottom: 1px solid var(--border-primary);
    color: var(--text-primary);
  }

  .budget-table tbody tr { cursor: pointer; }
  .budget-table tbody tr:hover { background: var(--bg-secondary); }

  .budget-table tbody tr.selected {
    background: var(--bg-tertiary);
    box-shadow: inset 3px 0 0 var(--text-muted);
  }

  .income-header th:first-child {
    border-left: 3px solid var(--accent-success, #22c55e);
    padding-left: 9px;
    color: var(--accent-success, #22c55e);
  }

  .budget-header th:first-child {
    border-left: 3px solid var(--accent-primary, #3b82f6);
    padding-left: 9px;
    color: var(--accent-primary, #3b82f6);
  }

  .col-number { font-family: var(--font-mono); text-align: right; white-space: nowrap; }
  .col-muted { color: var(--text-muted); font-weight: 400; }

  .col-rollover {
    font-size: 12px;
    line-height: 1.4;
  }
  .col-rollover span {
    display: block;
    white-space: nowrap;
  }

  .summary-row td { font-weight: 600; border-bottom: none; border-top: 2px solid var(--border-primary); background: var(--bg-secondary); }
  .add-row-tr td { padding: 0; border-bottom: none; }

  /* Remaining Hero Card */
  /* Summary Metrics */
  .summary-metrics {
    display: flex;
    gap: 1px;
    background: var(--border-primary);
    border-bottom: 1px solid var(--border-primary);
  }

  .metric-card {
    flex: 1;
    padding: 16px 20px;
    background: var(--bg-secondary);
  }

  .metric-label {
    font-size: 10px;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.5px;
    margin-bottom: 4px;
  }

  .metric-value {
    font-size: 18px;
    font-weight: 600;
    color: var(--text-primary);
    font-family: var(--font-mono, monospace);
  }

  .metric-sub {
    font-size: 11px;
    color: var(--text-muted);
    margin-top: 3px;
  }

  .coverage-line {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 8px 20px;
    background: var(--bg-secondary);
    border: none;
    border-bottom: 1px solid var(--border-primary);
    font-family: inherit;
    font-size: 13px;
    text-align: left;
    color: var(--text-secondary);
    cursor: pointer;
  }
  .coverage-line:hover {
    background: var(--bg-tertiary);
  }
  .coverage-warn {
    color: var(--accent-warning, #f59e0b);
    font-size: 12px;
  }
  .coverage-line-text {
    color: var(--text-secondary);
  }

  .coverage-intro {
    margin: 0;
    padding: var(--spacing-md) var(--spacing-lg);
    font-size: 12px;
    line-height: 1.5;
    color: var(--text-muted);
    border-bottom: 1px solid var(--border-primary);
  }

  .coverage-section {
    font-family: var(--font-mono);
    font-size: 12px;
  }

  .coverage-section-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px var(--spacing-lg);
    background: var(--bg-tertiary);
    border-bottom: 1px solid var(--border-primary);
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.5px;
    text-transform: uppercase;
    color: var(--text-secondary);
  }
  .coverage-count {
    color: var(--text-muted);
    font-weight: 400;
  }
  .coverage-link {
    margin-left: auto;
    background: none;
    border: none;
    padding: 0;
    font-family: inherit;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.5px;
    text-transform: uppercase;
    color: var(--text-muted);
    white-space: nowrap;
    cursor: pointer;
  }
  .coverage-link:hover {
    color: var(--accent-primary, #3b82f6);
  }

  .coverage-entry {
    border-bottom: 1px solid var(--border-primary);
  }
  .coverage-entry .txn-row {
    border-bottom: none;
    padding-bottom: 2px;
  }
  .coverage-matched {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 0 var(--spacing-lg) 6px calc(var(--spacing-lg) + 80px);
  }
  .coverage-chip {
    padding: 1px 6px;
    border-radius: 3px;
    background: var(--bg-tertiary);
    color: var(--text-secondary);
    font-family: var(--font-mono);
    font-size: 11px;
  }

  .tag-group {
    border-bottom: 1px solid var(--border-primary);
  }
  .tag-group-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px var(--spacing-lg);
    font-size: 12px;
  }
  .tag-name {
    flex: 0 0 auto;
    font-family: var(--font-mono);
    font-weight: 600;
    color: var(--text-primary);
    white-space: nowrap;
  }
  .tag-meta {
    flex: 0 0 auto;
    color: var(--text-muted);
    font-size: 11px;
    white-space: nowrap;
  }
  /* The hint is the flexible one - it truncates before the total or button do. */
  .tag-hint {
    flex: 0 1 auto;
    min-width: 0;
    color: var(--accent-warning, #f59e0b);
    font-size: 11px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tag-total {
    flex: 0 0 auto;
    min-width: 92px;
    margin-left: auto;
    text-align: right;
    font-family: var(--font-mono);
    color: var(--text-secondary);
    white-space: nowrap;
  }
  .tag-ignore-btn {
    flex: 0 0 auto;
    padding: 2px 8px;
    font-size: 11px;
    white-space: nowrap;
  }
  .tag-group .txn-row {
    border-bottom: none;
    opacity: 0.85;
  }

  .coverage-ignored {
    padding: var(--spacing-sm) var(--spacing-lg);
    border-top: 1px solid var(--border-primary);
    flex-shrink: 0;
  }
  .ignored-toggle {
    background: none;
    border: none;
    padding: 0;
    font-family: inherit;
    font-size: 11px;
    color: var(--text-muted);
    cursor: pointer;
  }
  .ignored-toggle:hover {
    color: var(--text-secondary);
  }
  .ignored-empty {
    padding-top: 6px;
    font-size: 11px;
    color: var(--text-muted);
  }
  .ignored-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding-top: 8px;
  }
  .ignored-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    border-radius: 3px;
    background: var(--bg-tertiary);
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--text-secondary);
  }
  .ignored-undo {
    background: none;
    border: none;
    padding: 0;
    font-size: 13px;
    line-height: 1;
    color: var(--text-muted);
    cursor: pointer;
  }
  .ignored-undo:hover {
    color: var(--text-primary);
  }

  .rollover-summary-line {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--spacing-md);
    padding: 8px 20px;
    background: var(--bg-secondary);
    border-bottom: 1px solid var(--border-primary);
    font-size: 13px;
  }
  .rollover-summary-text {
    color: var(--text-muted);
  }
  .rollover-edit-btn {
    padding: 3px 10px;
    font-size: 11px;
  }


  .add-row {
    display: block;
    width: 100%;
    padding: 6px var(--spacing-lg);
    background: transparent;
    border: none;
    border-bottom: 1px solid var(--border-primary);
    color: var(--text-muted);
    font-size: 12px;
    font-family: var(--font-mono);
    text-align: left;
    cursor: pointer;
  }

  .add-row:hover {
    background: var(--bg-secondary);
    color: var(--text-primary);
  }

  .row-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .row-bar {
    vertical-align: middle;
  }

  .bar-bg {
    height: 4px;
    max-width: 400px;
    background: var(--bg-tertiary);
    border-radius: 2px;
    overflow: hidden;
  }

  .bar-fill {
    height: 100%;
    border-radius: 2px;
    transition: width 0.2s;
  }


  .sidebar {
    width: 200px;
    flex-shrink: 0;
    border-left: 1px solid var(--border-primary);
    background: var(--bg-secondary);
    padding: var(--spacing-md);
    overflow-y: auto;
  }

  .sidebar-section { margin-bottom: var(--spacing-lg); }

  .sidebar-title {
    font-size: 11px;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.5px;
    margin-bottom: var(--spacing-sm);
  }

  .sidebar-empty {
    color: var(--text-muted);
    font-size: 12px;
    font-style: italic;
  }

  .detail-name {
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
  }

  .detail-type {
    font-size: 11px;
    color: var(--text-muted);
    text-transform: capitalize;
  }

  .tag-list {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  .tag {
    padding: 2px 6px;
    background: var(--accent-primary);
    color: var(--bg-primary);
    border-radius: 3px;
    font-size: 10px;
    font-weight: 600;
  }

  .tag-mode {
    font-size: 10px;
    color: var(--text-muted);
    margin-top: 4px;
    font-style: italic;
  }

  .detail-row {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    color: var(--text-muted);
    margin-bottom: 4px;
  }

  .detail-row.detail-remaining {
    font-weight: 600;
    color: var(--text-primary);
  }

  .detail-row.detail-separator {
    border-top: 1px solid var(--border-primary);
    margin: 4px 0;
    padding: 0;
  }

  .detail-row.detail-breakdown {
    font-size: 10px;
    color: var(--text-muted);
  }

  .mono { font-family: var(--font-mono); }
  .positive { color: var(--accent-success, #22c55e) !important; }
  .negative { color: var(--accent-danger, #ef4444) !important; }

  .trend-empty {
    color: var(--text-muted);
    font-size: 11px;
    font-style: italic;
  }

  .trend-chart {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .trend-row {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
  }

  .trend-month {
    width: 24px;
    color: var(--text-muted);
    flex-shrink: 0;
  }

  .trend-bar-container {
    flex: 1;
    height: 8px;
    background: var(--bg-tertiary);
    border-radius: 2px;
    overflow: hidden;
  }

  .trend-bar {
    height: 100%;
    background: var(--accent-primary);
    border-radius: 2px;
    transition: width 0.2s;
  }

  .trend-amount {
    width: 72px;
    text-align: right;
    color: var(--text-secondary);
    font-family: var(--font-mono);
    flex-shrink: 0;
  }

  .trend-avg {
    margin-top: 6px;
    font-size: 11px;
    color: var(--text-muted);
    font-family: var(--font-mono);
  }

  .transfer-group {
    margin-bottom: var(--spacing-md);
    padding: var(--spacing-sm);
    border-radius: 4px;
  }

  .transfer-group.incoming {
    background: color-mix(in srgb, var(--accent-primary) 10%, transparent);
    border-left: 2px solid var(--accent-primary);
  }

  .transfer-group.outgoing {
    background: rgba(107, 114, 128, 0.1);
    border-left: 2px solid var(--text-muted);
  }

  .transfer-group-label {
    font-size: 10px;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    margin-bottom: 4px;
  }

  .transfer-detail {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 11px;
    padding: 2px 0;
  }

  .transfer-from, .transfer-to {
    color: var(--text-secondary);
  }

  .transfer-amount {
    font-family: var(--font-mono);
    font-weight: 600;
  }

  .transfer-total {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 11px;
    padding-top: 4px;
    margin-top: 4px;
    border-top: 1px solid var(--border-primary);
    color: var(--text-secondary);
  }

  .shortcuts-footer {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 8px var(--spacing-lg);
    gap: var(--spacing-lg);
    flex-wrap: wrap;
    border-top: 1px solid var(--border-primary);
    background: var(--bg-secondary);
  }

  .shortcut {
    font-size: 11px;
    color: var(--text-muted);
    display: flex;
    align-items: center;
    gap: 2px;
  }

  .shortcut kbd {
    display: inline-block;
    padding: 2px 5px;
    font-size: 10px;
    color: var(--text-secondary);
    margin-right: 2px;
  }

  /* Modal styles */
  .modal-overlay {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 100;
  }

  .modal {
    background: var(--bg-secondary);
    border-radius: 8px;
    max-width: 90vw;
    display: flex;
    flex-direction: column;
    box-shadow: 0 10px 40px rgba(0, 0, 0, 0.2);
  }

  .modal-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: var(--spacing-md) var(--spacing-lg);
    border-bottom: 1px solid var(--border-primary);
    flex-shrink: 0;
  }

  .modal-title {
    font-weight: 600;
    color: var(--text-primary);
  }

  .close-btn, .modal-close {
    background: none;
    border: none;
    font-size: 20px;
    color: var(--text-muted);
    cursor: pointer;
    line-height: 1;
    padding: 0;
    width: 24px;
    height: 24px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .close-btn:hover, .modal-close:hover {
    color: var(--text-primary);
  }

  .modal-body {
    flex: 1;
    overflow-y: auto;
  }

  .modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--spacing-sm);
    padding: var(--spacing-md) var(--spacing-lg);
    border-top: 1px solid var(--border-primary);
    flex-shrink: 0;
  }

  .modal-loading, .modal-empty {
    padding: var(--spacing-xl);
    text-align: center;
    color: var(--text-muted);
  }

  .txn-list {
    flex: 1;
    overflow-y: auto;
    font-family: var(--font-mono);
    font-size: 12px;
  }

  .txn-row {
    display: flex;
    gap: var(--spacing-md);
    padding: 6px var(--spacing-lg);
    border-bottom: 1px solid var(--border-primary);
  }

  .txn-date {
    flex: 0 0 80px;
    color: var(--text-muted);
    white-space: nowrap;
  }

  .txn-desc {
    flex: 1 1 auto;
    min-width: 0;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Wide enough for -$12,345.67 without wrapping; description truncates instead. */
  .txn-amount {
    flex: 0 0 auto;
    min-width: 92px;
    text-align: right;
    white-space: nowrap;
    color: var(--text-primary);
  }

  .txn-amount.negative { color: var(--accent-danger, #ef4444); }

  .modal-footer {
    display: flex;
    justify-content: space-between;
    padding: var(--spacing-md) var(--spacing-lg);
    border-top: 1px solid var(--border-primary);
    font-size: 12px;
    color: var(--text-muted);
  }

  .form {
    padding: var(--spacing-lg);
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
  }

  .form label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    color: var(--text-secondary);
  }

  .form label.checkbox {
    flex-direction: row;
    align-items: center;
    gap: 8px;
  }

  .form input, .form select {
    padding: 8px;
    background: var(--bg-primary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    color: var(--text-primary);
    font-size: 13px;
  }

  .form input:focus, .form select:focus {
    outline: none;
    border-color: var(--accent-primary);
  }

  .form select {
    appearance: none;
    -webkit-appearance: none;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='%239ca3af' d='M2 4l4 4 4-4'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 8px center;
    padding-right: 28px;
    cursor: pointer;
  }

  /* Tag input autocomplete */
  .tag-input-wrapper {
    position: relative;
  }

  .tag-input-wrapper input {
    width: 100%;
    padding: 8px;
    background: var(--bg-primary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    color: var(--text-primary);
    font-size: 13px;
  }

  .tag-input-wrapper input:focus {
    outline: none;
    border-color: var(--accent-primary);
  }

  .tag-autocomplete-dropdown {
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    background: var(--bg-secondary);
    border: 1px solid var(--border-primary);
    border-top: none;
    border-radius: 0 0 4px 4px;
    max-height: 200px;
    overflow-y: auto;
    z-index: 10;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
  }

  .autocomplete-item {
    display: block;
    width: 100%;
    padding: 8px 12px;
    background: none;
    border: none;
    text-align: left;
    font-size: 13px;
    color: var(--text-primary);
    cursor: pointer;
  }

  .autocomplete-item:hover, .autocomplete-item.selected {
    background: var(--accent-primary);
    color: var(--on-accent, white);
  }

  /* RowMenu styles */
  .menu-backdrop {
    position: fixed;
    inset: 0;
    z-index: 99;
    background: transparent;
    border: none;
    cursor: default;
  }

  .context-menu {
    position: fixed;
    z-index: 200;
    min-width: 160px;
    background: var(--bg-secondary);
    border: 1px solid var(--border-primary);
    border-radius: 6px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
    overflow: hidden;
    padding: 4px 0;
  }

  .menu-item {
    display: block;
    width: 100%;
    padding: 8px 12px;
    background: transparent;
    border: none;
    color: var(--text-primary);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
    transition: background 0.1s;
  }

  .menu-item:hover {
    background: var(--bg-tertiary);
  }

  .menu-item.danger {
    color: var(--accent-danger, #ef4444);
  }

  .menu-item.danger:hover {
    background: color-mix(in srgb, var(--accent-danger) 10%, transparent);
  }

  /* Transfer modal */
  .transfer-modal-content {
    padding: var(--spacing-md) var(--spacing-lg);
  }

  .transfer-header {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: var(--spacing-lg);
    padding-bottom: var(--spacing-md);
    border-bottom: 1px solid var(--border-primary);
  }

  .transfer-source {
    font-size: 16px;
    font-weight: 600;
    color: var(--text-primary);
  }

  .transfer-variance {
    font-size: 12px;
    font-family: var(--font-mono);
  }

  .transfer-rows {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
    margin-bottom: var(--spacing-md);
  }

  .transfer-row {
    display: flex;
    gap: var(--spacing-sm);
    align-items: flex-end;
  }

  .transfer-to-label {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    color: var(--text-secondary);
  }

  .transfer-to-label select {
    padding: 8px;
    background: var(--bg-primary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    color: var(--text-primary);
    font-size: 13px;
    appearance: none;
    -webkit-appearance: none;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='%239ca3af' d='M2 4l4 4 4-4'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 8px center;
    padding-right: 28px;
    cursor: pointer;
  }

  .transfer-amount-label {
    width: 100px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    color: var(--text-secondary);
  }

  .transfer-amount-label input {
    padding: 8px;
    background: var(--bg-primary);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    color: var(--text-primary);
    font-size: 13px;
    font-family: var(--font-mono);
  }

  .transfer-row-delete {
    width: 32px;
    height: 32px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    color: var(--text-muted);
    font-size: 18px;
    cursor: pointer;
  }

  .transfer-row-delete:hover {
    background: var(--accent-danger);
    border-color: var(--accent-danger);
    color: var(--on-danger, white);
  }

  .add-transfer-btn {
    width: 100%;
    padding: 8px;
    background: transparent;
    border: 1px dashed var(--border-primary);
    border-radius: 4px;
    color: var(--text-muted);
    font-size: 12px;
    cursor: pointer;
    margin-bottom: var(--spacing-md);
  }

  .add-transfer-btn:hover {
    background: var(--bg-tertiary);
    border-color: var(--accent-primary);
    color: var(--text-primary);
  }

  .transfer-summary {
    padding: var(--spacing-sm) var(--spacing-md);
    background: var(--bg-tertiary);
    border-radius: 4px;
    font-size: 12px;
  }

  .transfer-summary-row {
    display: flex;
    justify-content: space-between;
    margin-bottom: 4px;
    color: var(--text-secondary);
  }

  .transfer-summary-row:last-child {
    margin-bottom: 0;
  }

  /* Reset modal */
  .reset-modal-content {
    padding: var(--spacing-lg);
  }

  .reset-form-group {
    margin-bottom: var(--spacing-md);
  }

  .reset-label {
    display: block;
    font-size: 12px;
    font-weight: 500;
    color: var(--text-secondary);
    margin-bottom: var(--spacing-sm);
  }

  .reset-hint {
    margin: 0 0 var(--spacing-sm) 0;
    font-size: 12px;
    color: var(--text-muted);
  }

  .reset-copy-btn {
    padding: 8px 16px;
    border-radius: 4px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    border: none;
    background: var(--accent-primary);
    color: var(--on-accent, white);
  }

  .reset-copy-btn:hover:not(:disabled) { opacity: 0.9; }
  .reset-copy-btn:disabled { opacity: 0.5; cursor: not-allowed; }

  .reset-delete-btn {
    padding: 8px 16px;
    border-radius: 4px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    border: none;
    background: var(--accent-danger);
    color: var(--on-danger, white);
  }

  .reset-delete-btn:hover { opacity: 0.9; }

  .reset-divider {
    display: flex;
    align-items: center;
    gap: var(--spacing-md);
    margin: var(--spacing-lg) 0;
    color: var(--text-muted);
    font-size: 12px;
  }

  .reset-divider::before,
  .reset-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border-primary);
  }
</style>
