// Options: connect the extension to the user's AppReader sync server.
import { ApiError, clearSettings, connect, getSettings } from "./api";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = $<HTMLFormElement>("connect");
const connected = $<HTMLElement>("connected");
const error = $<HTMLElement>("error");

async function render() {
  const s = await getSettings();
  connected.hidden = !s;
  form.hidden = !!s;
  if (s) $("server-name").textContent = s.server;
}

form.onsubmit = async (ev) => {
  ev.preventDefault();
  const button = form.querySelector("button")!;
  button.disabled = true;
  button.textContent = "Connecting…";
  error.hidden = true;
  try {
    await connect($<HTMLInputElement>("server").value, $<HTMLInputElement>("key").value);
    $<HTMLInputElement>("key").value = "";
    await render();
  } catch (e) {
    error.textContent = e instanceof ApiError ? e.message : `Couldn't connect: ${(e as Error).message}`;
    error.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = "Connect";
  }
};

$("disconnect").onclick = async () => {
  await clearSettings();
  await render();
};

void render();
