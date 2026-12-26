import { useState } from "react";
import { ApiError, del, dismissSession, errorText } from "../api";
import type { Server } from "../servers";
import { tileKey } from "./model";

export type SessionTarget = { server: Server; id: number };

export function useSessionTermination() {
  const [error, setError] = useState("");

  // Only a successful kill or an already-missing row lets the UI drop a
  // session. A directory close can succeed on one host and fail on another.
  async function terminate(targets: SessionTarget[]) {
    setError("");
    const ended = new Set<string>();
    const failures: string[] = [];
    await Promise.all(
      targets.map(async ({ server, id }) => {
        try {
          await del(server, `/api/sessions/${id}`);
          await dismissSession(server, id);
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 404)) {
            failures.push(`${server.name} #${id} — ${errorText(e)}`);
            return;
          }
        }
        ended.add(tileKey({ serverId: server.id, sessionId: id }));
      }),
    );
    if (failures.length) setError(failures.join(" · "));
    return ended;
  }

  const terminationError = error && (
    <div className="server-status-banner" role="alert">
      Couldn’t terminate {error}{" "}
      <button type="button" onClick={() => setError("")}>
        Dismiss
      </button>
    </div>
  );
  return { terminate, terminationError };
}
