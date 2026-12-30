import { RadioTower } from "lucide-react";
import { call, type AppState } from "../api";
import { CopyButton } from "./ResultTabs";

/** Start and stop the mock server, and copy the address an app should use. */
export function MockCard({ state, project }: { state: AppState; project: string }) {
  const { mock } = state;
  const name = state.projects?.find((p) => p.id === project)?.name ?? project;
  const unrun = (state.endpoints ?? []).filter((e) => e.project === mock?.project && e.health.state === "none").length;
  // The extension reports a failure itself.
  const send = (method: string) => void call(method, { project })?.catch(() => {});
  const rows: [string, string][] = mock
    ? [["This computer", mock.local], ...mock.network.map((u): [string, string] => ["Phone on the same Wi-Fi", u]), ["Android emulator", mock.emulator]]
    : [];

  return (
    <section className="card mock">
      <div className="row gap-s wrap">
        <h2 className="grow">Mock server</h2>
        {mock ? (
          <>
            <button onClick={() => send("mockLog")}>Show log</button>
            <button onClick={() => send("mockStop")}>Stop</button>
          </>
        ) : (
          <button className="primary" onClick={() => send("mockStart")}>
            <RadioTower size={14} /> Start mock server
          </button>
        )}
      </div>
      {!mock && <p className="muted small">Serves your saved responses as a local API, so your app works before the backend does or while it is down.</p>}
      {mock && (
        <>
          {mock.project !== project && (
            <p className="small">
              Serving <b>{mock.name}</b>.{" "}
              <button className="link" onClick={() => send("mockStart")}>
                Serve {name} instead
              </button>
            </p>
          )}
          <p className="muted small">Set your app's base URL to one of these:</p>
          <table className="kv readonly">
            <tbody>
              {rows.map(([label, url]) => (
                <tr key={url}>
                  <td>{label}</td>
                  <td>
                    <code>{url}</code>
                  </td>
                  <td>
                    <CopyButton text={url} label={`Copy ${label} URL`} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">
            {mock.network.length ? "Anyone on your network can reach it. Turn the apilot.mock.lan setting off to keep it on this computer." : "Only this computer can reach it (the apilot.mock.lan setting is off)."}
          </p>
          {unrun > 0 && (
            <p className="muted small">
              {unrun} endpoint{unrun === 1 ? " has" : "s have"} never run and {unrun === 1 ? "answers" : "answer"} 404. Run all once to fill them.
            </p>
          )}
        </>
      )}
    </section>
  );
}
