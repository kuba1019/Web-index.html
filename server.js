<script>
window.BRON_API = "";
window.BRON_TOKEN = "bron-kot-2917-lampa-wisnia";
const $ = s => document.querySelector(s);

const API_URL = (window.BRON_API || "").replace(/\/+$/, "");
const STORAGE_KEY = "bron.chats.v1";

let chats = [];
let cur = null;
let busy = false;
let searchOn = false;
let speakOn = false;
try {
  speakOn = localStorage.getItem("bron.spk") === "1";
} catch {}

let voiceMode = false;
let rec = null;

function loadChats() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    chats = Array.isArray(parsed) ? parsed : [];
  } catch {
    chats = [];
  }
  if (chats.length && !cur) cur = chats[0].id;
}

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(chats));
  } catch {}
}

function currentChat() {
  return chats.find(k => k.id === cur) || null;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatMsg(t) {
  const safe = escapeHtml(t);
  return safe
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\n/g, "<br>");
}

function bubble(role, text) {
  const msgs = $("#msgs");
  const hero = $(".hero");
  if (hero) hero.remove();
  const d = document.createElement("div");
  d
