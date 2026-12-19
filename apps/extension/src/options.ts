// Options: connect the extension to the user's AppReader sync server.
import { ApiError, connect, disconnect, getSettings } from "./api";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = $<HTMLFormElement>("connect");
const connected = $<HTMLElement>("connected");
const error = $<HTMLElement>("error");

async function render() {
  const s = await getSettings();
  connected.hidden = !s;
  form.hidden = !!s;
  if (s) {
    $("server-name").textContent = s.server;
    $("user-name").textContent = s.username ?? "";
    $("as-user").hidden = !s.username;
  }
}

form.onsubmit = async (ev) => {
  ev.preventDefault();
  const button = form.querySelector("button")!;
  button.disabled = true;
  button.textContent = "Signing in…";
  error.hidden = true;
  try {
    await connect($<HTMLInputElement>("server").value, $<HTMLInputElement>("username").value, $<HTMLInputElement>("password").value);
    $<HTMLInputElement>("password").value = "";
    await render();
  } catch (e) {
    error.textContent = e instanceof ApiError ? e.message : `Couldn't connect: ${(e as Error).message}`;
    error.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = "Sign in";
  }
};

$("disconnect").onclick = async () => {
  await disconnect();
  await render();
};

void render();
