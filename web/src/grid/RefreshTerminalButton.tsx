export default function RefreshTerminalButton({ sessionId, onRefresh }: { sessionId: number; onRefresh: () => void }) {
  return (
    <button
      type="button"
      aria-label={`Refresh terminal for session ${sessionId}`}
      title="Refresh terminal display"
      onClick={(event) => {
        if (event.detail <= 1) onRefresh();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M13.5 6a5.8 5.8 0 1 0 0 4M13.5 2v4h-4" />
      </svg>
    </button>
  );
}
