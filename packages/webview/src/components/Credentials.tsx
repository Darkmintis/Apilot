import { useCallback, useEffect, useState } from "react";
import { call } from "../api";

export interface Variable {
  name: string;
  type: "text" | "secret";
  value?: string;
  hasValue?: boolean;
}

/** A value that is exactly one reference, like `{{authToken}}`. */
const REFERENCE = /^\s*\{\{\s*([A-Za-z_]\w*)\s*\}\}\s*$/;
const REFERENCES = /\{\{\s*([A-Za-z_]\w*)\s*\}\}/g;

/** Names of headers, parameters, body fields and variables that hold credentials. */
export const isSecretName = (name: string) =>
  // core's isSecretVariable, plus signatures
  /(password|passwd|pwd|secret|secret[-_]?key|token|api[-_]?key|authorization|credentials|private[-_]?key|access[-_]?key|stripe[-_]?key|session([-_]?id)?|jwt|cookie|signature)$/i.test(name) &&
  !/(page|next|continuation|sync|cursor)[-_]?token$/i.test(name);

/** Secrets being written. Send waits for this, so a just-pasted token is used. */
export const pendingSecrets = { current: Promise.resolve<unknown>(undefined) };

export interface Vault {
  env: string;
  list: Variable[];
  /** Keep a value in the OS keychain under `name`. Resolves to "" or the error. */
  store: (name: string, value: string) => Promise<string>;
}

export function useVault(env: string, project: string | undefined, version: number): Vault {
  const [list, setList] = useState<Variable[]>([]);
  const reload = useCallback(
    () =>
      call<{ variables?: Variable[] }>("variables", { env, project }).then(
        (r) => setList(r?.variables ?? []),
        () => setList([])
      ),
    [env, project]
  );
  useEffect(() => void reload(), [reload, version]);
  const store = useCallback(
    (name: string, value: string) => {
      const done = call("setSecret", { env, project, name, value }).then(
        () => reload().then(() => ""),
        (e: Error) => e.message
      );
      pendingSecrets.current = done;
      return done;
    },
    [env, project, reload]
  );
  return { env, list, store };
}

/** A variable name that does not overwrite one already holding something. */
function freeName(list: Variable[], wanted: string): string {
  let name = wanted;
  for (let n = 2; list.some((v) => v.name === name && (v.type === "text" || v.hasValue)); n++) name = `${wanted}${n}`;
  return name;
}

const variableName = (key: string) =>
  /^authorization$/i.test(key)
    ? "authToken"
    : key.toLowerCase().replace(/[^a-z0-9_]+(\w)?/g, (_, c: string | undefined) => (c ?? "").toUpperCase()).replace(/^(\d)/, "_$1") || "secret";

/**
 * One credential. The developer pastes the real value; it goes to the OS
 * keychain and the endpoint file only ever holds `{{name}}`.
 */
export function SecretField({ label, value, fallback, vault, onChange }: {
  label: string;
  value: string;
  fallback: string;
  vault: Vault;
  /** Omit when the reference cannot be changed from here. */
  onChange?: (value: string) => void;
}) {
  const ref = REFERENCE.exec(value)?.[1];
  // With nothing referenced yet, don't write over a secret that already has a value.
  const name = ref ?? freeName(vault.list, fallback);
  const variable = vault.list.find((v) => v.name === ref);
  const literal = !!value.trim() && !value.includes("{{");
  const [typed, setTyped] = useState("");
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");

  const save = async () => {
    if (!typed) return;
    const secret = typed;
    setTyped("");
    const failed = await vault.store(name, secret);
    setError(failed);
    if (failed) setTyped(secret);
    else if (!ref) onChange?.(`{{${name}}}`);
  };

  const move = async () => {
    const target = freeName(vault.list, fallback);
    const failed = await vault.store(target, value);
    setError(failed);
    if (!failed) onChange?.(`{{${target}}}`);
  };

  // Anything other than one {{secret}} is shown as text.
  if (editing || literal || (value.includes("{{") && !ref) || variable?.type === "text") {
    return (
      <div className="secret">
        <label className="field">
          <span>{label}</span>
          <input value={value} onChange={(e) => onChange?.(e.target.value)} onBlur={() => setEditing(false)} autoFocus={editing} spellCheck={false} aria-label={label} />
        </label>
        {literal && (
          <div className="banner warn row gap-s wrap">
            <span className="grow">This value is saved in the file and would be committed to git.</span>
            <button onClick={move}>Move to keychain</button>
          </div>
        )}
        {variable?.type === "text" && <p className="hint muted small">{ref} is a text variable, stored in the environment file.</p>}
        {error && <div className="banner error">{error}</div>}
      </div>
    );
  }

  return (
    <div className="secret">
      <div className="field">
        <span>{label}</span>
        <div className="row gap-s">
          <input
            type="password"
            className="grow"
            value={typed}
            autoComplete="off"
            aria-label={label}
            placeholder={variable?.hasValue ? "•••••••• saved, paste to replace" : "paste the value here"}
            onChange={(e) => setTyped(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => e.key === "Enter" && void save()}
          />
          <button disabled={!typed} onMouseDown={(e) => e.preventDefault()} onClick={save}>
            Save secret
          </button>
        </div>
      </div>
      <p className="hint muted small">
        <span className={`dot ${variable?.hasValue ? "passed" : "none"}`} />
        {variable?.hasValue ? "Saved in your OS keychain" : "Not set"} for {vault.env} as <code>{`{{${name}}}`}</code>
        {onChange && (
          <button className="link" onClick={() => setEditing(true)}>
            change
          </button>
        )}
      </p>
      {error && <div className="banner error">{error}</div>}
    </div>
  );
}

/**
 * Credentials in headers, parameters or a body: a paste box for each
 * `{{secret}}` used, and a way out for values typed in literally.
 */
export function Secrets({ map, vault, onChange }: {
  map?: Record<string, unknown>;
  vault: Vault;
  onChange: (map: Record<string, string>) => void;
}) {
  const [error, setError] = useState("");
  const entries = Object.entries(map ?? {}).filter((e): e is [string, string] => typeof e[1] === "string");
  const literals = entries.filter(([k, v]) => isSecretName(k) && v.trim() && !v.includes("{{"));
  // An undeclared name is a secret if it, or the header it fills, is named like one.
  const used = [...new Set(entries.flatMap(([key, value]) =>
    [...value.matchAll(REFERENCES)].map((m) => m[1]!).filter((n) => {
      const known = vault.list.find((v) => v.name === n);
      return known ? known.type === "secret" : isSecretName(n) || isSecretName(key);
    })
  ))];
  if (!literals.length && !used.length) return null;

  const move = async (key: string, value: string) => {
    // "Bearer abc" keeps its scheme; only the token moves.
    const [, scheme = "", secret = value] = /^((?:Bearer|Token|Basic|ApiKey)\s+)([\s\S]+)$/i.exec(value) ?? [];
    const name = freeName(vault.list, variableName(key));
    const failed = await vault.store(name, secret);
    setError(failed);
    if (!failed) onChange({ ...(map as Record<string, string>), [key]: `${scheme}{{${name}}}` });
  };

  return (
    <div className="form secrets">
      {literals.map(([k, v]) => (
        <div key={k} className="banner warn row gap-s wrap">
          <span className="grow">
            <code>{k}</code> holds a value that would be saved in the file and committed to git.
          </span>
          <button onClick={() => move(k, v)}>Move to keychain</button>
        </div>
      ))}
      {used.map((n) => (
        <SecretField key={`${vault.env}:${n}`} label={n} value={`{{${n}}}`} fallback={n} vault={vault} />
      ))}
      {error && <div className="banner error">{error}</div>}
    </div>
  );
}
