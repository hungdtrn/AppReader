// Choosing the AI: Claude with your own key, or any OpenAI-compatible server
// (e.g. Ollama on this computer). Saved on this device only.

import { useState } from "react";
import { createPortal } from "react-dom";
import { type AiSettings, DEFAULT_BASE_URL, DEFAULT_MODEL, type Provider } from "../ai/settings";

interface Props {
  current: AiSettings | null;
  onSave: (s: AiSettings | null) => void;
  onCancel: () => void;
}

export function AiSettingsForm({ current, onSave, onCancel }: Props) {
  const [provider, setProvider] = useState<Provider>(current?.provider ?? "anthropic");
  const [apiKey, setApiKey] = useState(current?.apiKey ?? "");
  const [model, setModel] = useState(current?.model ?? DEFAULT_MODEL.anthropic);
  const [baseURL, setBaseURL] = useState(current?.baseURL ?? "");

  // A dialog over everything, so the Related list and the Ask box keep their room.
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
    <form
      className="ai-settings modal"
      role="dialog"
      aria-modal="true"
      aria-label="AI settings"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ provider, apiKey: apiKey.trim(), model: model.trim() || DEFAULT_MODEL[provider], baseURL: baseURL.trim() });
      }}
    >
      <h2>AI settings</h2>
      <p className="hint">Your key is kept on this device only. Questions and the passages they use are sent to the service you choose.</p>
      <label>
        Service
        <select
          value={provider}
          onChange={(e) => {
            const p = e.target.value as Provider;
            setProvider(p);
            if (!model || model === DEFAULT_MODEL[provider]) setModel(DEFAULT_MODEL[p]);
          }}
        >
          <option value="anthropic">Claude (Anthropic API key)</option>
          <option value="openai">OpenAI-compatible (Ollama, LM Studio, OpenAI…)</option>
        </select>
      </label>
      <label>
        API key{provider === "openai" ? " (if the server needs one)" : ""}
        <input type="password" value={apiKey} autoComplete="off" onChange={(e) => setApiKey(e.target.value)} placeholder={provider === "anthropic" ? "sk-ant-…" : ""} />
      </label>
      <label>
        Model
        <input value={model} onChange={(e) => setModel(e.target.value)} placeholder={DEFAULT_MODEL[provider]} />
      </label>
      <label>
        Server address (optional)
        <input value={baseURL} onChange={(e) => setBaseURL(e.target.value)} placeholder={DEFAULT_BASE_URL[provider]} />
      </label>
      <div className="ai-settings-actions">
        {current && (
          <button type="button" className="link danger" onClick={() => onSave(null)}>
            Remove
          </button>
        )}
        <span />
        <button type="button" className="link" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary">Save</button>
      </div>
    </form>
    </div>,
    document.body,
  );
}
