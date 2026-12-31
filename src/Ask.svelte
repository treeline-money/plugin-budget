<script lang="ts">
  /** Asks before something that can't be undone. */
  interface Props {
    title: string;
    message: string;
    action: string;
    onyes: () => void;
    onno: () => void;
  }
  let { title, message, action, onyes, onno }: Props = $props();

  // The safe answer is the one Enter gives.
  function focus(node: HTMLElement) {
    node.focus();
  }

  function handleKeyDown(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "Escape") onno();
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<div class="ask-backdrop" onclick={onno} onkeydown={handleKeyDown} role="presentation">
  <div class="ask" onclick={(e) => e.stopPropagation()} role="alertdialog" aria-modal="true" aria-label={title} tabindex="-1">
    <h3>{title}</h3>
    <p>{message}</p>
    <div class="ask-actions">
      <button class="ask-no" onclick={onno} use:focus>Cancel</button>
      <button class="ask-yes" onclick={onyes}>{action}</button>
    </div>
  </div>
</div>

<style>
  .ask-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1100;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.5);
  }

  .ask {
    width: 380px;
    max-width: calc(100vw - 32px);
    padding: 20px;
    background: var(--bg-secondary);
    border: 1px solid var(--border-primary);
    border-radius: 8px;
    box-shadow: var(--shadow-lg);
    color: var(--text-primary);
  }

  h3 {
    margin: 0 0 8px;
    font-size: 15px;
    font-weight: 600;
  }

  p {
    margin: 0 0 20px;
    font-size: 13px;
    line-height: 1.5;
    color: var(--text-secondary);
  }

  .ask-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  button {
    padding: 7px 14px;
    border: 1px solid var(--border-primary);
    border-radius: 6px;
    background: var(--bg-tertiary);
    color: var(--text-primary);
    font-family: inherit;
    font-size: 13px;
    cursor: pointer;
  }

  button:hover {
    background: var(--bg-hover);
  }

  .ask-yes {
    background: transparent;
    border-color: var(--accent-danger);
    color: var(--accent-danger);
  }
</style>
