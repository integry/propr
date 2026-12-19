export interface AgentLoginTakeover {
  /** Why this dialog could not start its own login. */
  message: string;
  takingOver: boolean;
  onTakeOver: () => void;
}

/** A login for this agent is open elsewhere and this dialog has no session of its own. */
export function AgentLoginTakeoverNotice({ message, takingOver, onTakeOver }: AgentLoginTakeover) {
  return (
    <div className="space-y-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="alert">
      <p className="[overflow-wrap:anywhere]">{message}</p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>This login is open elsewhere.</span>
        <button
          type="button"
          onClick={onTakeOver}
          disabled={takingOver}
          className="rounded-md border border-amber-300 bg-white px-3 py-1 text-sm font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-60"
        >
          {takingOver ? 'Taking over…' : 'Take over'}
        </button>
      </div>
    </div>
  );
}
