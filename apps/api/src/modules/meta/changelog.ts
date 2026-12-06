/**
 * Weekly changelog, newest first. The app shows it at /changelog and marks the
 * newest entry as unseen until the user opens it.
 *
 * Adding a week: put a new object at the top. `id` is the ISO week (YYYY-Www),
 * `date` the Monday it shipped. Keep titles short and bodies to one or two sentences.
 */
export type ChangeKind = "new" | "improved" | "fixed";
export interface ChangeItem {
  kind: ChangeKind;
  title: string;
  body: string;
  /** In-app route to try it, e.g. "/agents". */
  href?: string;
}
export interface ChangelogEntry {
  id: string;
  date: string;
  version: string;
  title: string;
  summary: string;
  items: ChangeItem[];
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    id: "2026-W50",
    date: "2026-12-07",
    version: "0.5.0",
    title: "Private by default, and Mercury at night",
    summary: "Direct messages and groups are now end-to-end encrypted. Friends come first, profiles can move, Mercury has a night theme, a new logo and a Mac app.",
    items: [
      { kind: "new", title: "One place for you", body: "Tap your avatar (or You on a phone) for your profile card, Customize profile and banner, Day or Night, Activity, docks, Connections and settings. Home shows how much of your profile is set up, and accepting a friend request offers Say hi.", href: "/settings/profile" },
      { kind: "new", title: "Docks inside Messages", body: "Your docks sit at the top of Messages, and the Docks tab lists every channel next to your chats, unread first.", href: "/chats?view=docks" },
      { kind: "new", title: "End-to-end encrypted chats", body: "Messages in DMs and groups are locked on your device and only open on the devices of the people in the chat. Not even Mercury can read them. Compare the safety code in chat info to be sure nobody is in the middle.", href: "/chats" },
      { kind: "new", title: "Friend requests", body: "Send a request by @username and message once they accept. Requests wait for you in Activity, where you can accept or decline them.", href: "/activity" },
      { kind: "new", title: "Night theme", body: "Settings, Appearance switches between Day, Night or your device setting. Night is an ink-violet sky with the same frosted panels.", href: "/settings/appearance" },
      { kind: "new", title: "Animated banners", body: "Six moving covers for your profile: Aurora, Starfield, Lava lamp, Tide, Equalizer and Orbit. They hold still when you prefer less motion.", href: "/settings/profile" },
      { kind: "new", title: "Connections", body: "Show what you are listening to on Spotify and link GitHub, YouTube, Twitch, X, Instagram, TikTok, Reddit, Steam, Bluesky, LinkedIn or your website on your profile. You choose which ones people see.", href: "/settings/connections" },
      { kind: "new", title: "Mercury for Mac", body: "A universal app for Apple silicon and Intel joins Windows, Linux and Android. Every app updates itself on Mondays and shows you what changed.", href: "/settings/preferences" },
      { kind: "new", title: "Add people to a group", body: "Open a group's info and choose Add people to bring in more friends.", href: "/chats" },
      { kind: "new", title: "A new look for Mercury", body: "A new pixel logo based on the Mercury symbol, and the official @mercury account to welcome you, answer questions and share news.", href: "/u/mercury" },
      { kind: "improved", title: "Check for updates any time", body: "Settings, Preferences has a Check for updates button, so you don't have to wait for Monday.", href: "/settings/preferences" },
      { kind: "improved", title: "Clear Terms at sign-up", body: "New accounts tick a box to accept the Terms and Privacy Policy, with links to read both first." },
      { kind: "fixed", title: "Your Gemini model sticks", body: "Picking a model like Gemini 3.5 Flash in Agents settings is saved and used. Retired models are swapped out automatically.", href: "/ai" },
    ],
  },
  {
    id: "2026-W49",
    date: "2026-11-30",
    version: "0.4.0",
    title: "Your own device, and a calmer look",
    summary: "Pair your PC, VPS or phone and run Claude Code, Codex and Cursor from Mercury with a real terminal next to them. Plus Voxel Serenity, a new Home, Plugins, email sign-in, friends and Grace on your own key.",
    items: [
      { kind: "new", title: "Run Claude Code, Codex and Cursor on your device", body: "Pair a PC, VPS or Termux phone with one command and start a chat from New run. You see the agent think, each tool it uses and how long it took, and it asks before risky changes. Switch Build or Plan, effort and model from chips, fork a chat, and get a nudge when it needs you.", href: "/ai/device" },
      { kind: "new", title: "A real terminal", body: "Open a shell on your device from Agents, or start Grok Build, OpenCode, Gemini, DeepSeek Harness or Antigravity in their own tab. On phones, a key row gives you Ctrl, Alt, Tab and arrows.", href: "/ai/term" },
      { kind: "new", title: "Set up your device from Mercury", body: "Install and update coding CLIs with a live log, add skills from GitHub, install REA for reverse engineering, and check which GitHub account and commit name your agents use.", href: "/ai/device/tools" },
      { kind: "new", title: "Plugins for agents", body: "Agents → Plugins sets up Cursor, Codex, OpenCode, Antigravity and Claude Code with one script that installs what they need. It also connects GitHub with your own token and talks to an Android phone over USB, right from the browser.", href: "/ai/plugins" },
      { kind: "new", title: "A calmer Mercury", body: "A new light look called Voxel Serenity: soft sky, frosted panels, chunky pixel icons and a Home screen that gathers your messages, runs and docks in one place.", href: "/home" },
      { kind: "new", title: "A gentle first setup", body: "New accounts get six short steps: pick a colour and status, say what brings you here, choose how loud Mercury should be and bring an AI key if you like. Skip any of it, or finish later from where you left off.", href: "/start" },
      { kind: "improved", title: "Agent runs you can follow", body: "Each run shows a step meter, a card per tool tinted by what it does, and a clear approval card that shows exactly what the agent wants to change before you allow it once.", href: "/ai" },
      { kind: "new", title: "Profiles with their own colour", body: "Every person page has a cover in their colour, Message and Add friend in one place, and the docks and groups you share. Your own page tells you who can see it.", href: "/u/maya" },
      { kind: "improved", title: "Edit your profile with a live preview", body: "Settings, Profile shows your card exactly as others see it while you type. Pick a colour, tap a status idea, and save from the bar that slides up when something changed.", href: "/settings/profile" },
      { kind: "improved", title: "Settings you can see working", body: "Quiet hours draw your day as a strip, Privacy shows what a friend sees as you flip read receipts and typing, Preferences types a message to show what Enter does, and Server shows a live status light.", href: "/settings/notifications" },
      { kind: "improved", title: "Sign-in runs on Supabase", body: "Servers with Supabase set keep passwords in Supabase Auth and files in Supabase Storage, with row level security on every table. You sign in with your username or email like before, and older accounts move over the next time you sign in.", href: "/settings/server" },
      { kind: "improved", title: "Docks, Activity and Settings redrawn", body: "Docks get tinted covers and a Join that pops, Activity groups what is new with a bell that rings until you have looked, and Settings has a profile card and icon nav. Calls and sign-in match too.", href: "/docks" },
      { kind: "improved", title: "Messages feel softer", body: "Rounder bubbles, a tactile composer and clearer rows in the list, so long threads are easier to scan.", href: "/chats" },
      { kind: "new", title: "Sign in with email or username", body: "Use whichever you remember. Forgot your password? A reset link now lands in your inbox.", href: "/settings/account" },
      { kind: "new", title: "Grace runs on your key", body: "Add an OpenRouter or Gemini key in Agents settings. Replies stream straight from the model, and the key stays on your device.", href: "/ai" },
      { kind: "new", title: "Friends", body: "Add people by @username. They get a notification, and adding each other back makes it mutual.", href: "/friends/add" },
      { kind: "new", title: "This changelog", body: "Every week, what shipped and where to try it. A dot on Changelog and on You tells you when there is something new." },
      { kind: "improved", title: "Safer accounts", body: "Ten wrong passwords lock sign-in for 15 minutes, and resetting a password signs out every other device." },
      { kind: "fixed", title: "Email confirmation works", body: "Confirmation links now arrive by email and open straight into the app.", href: "/settings" },
    ],
  },
  {
    id: "2026-W48",
    date: "2026-11-23",
    version: "0.2.0",
    title: "Ember, everywhere",
    summary: "A redesign of every screen, with calmer surfaces and motion that responds to you.",
    items: [
      { kind: "improved", title: "Every flow redrawn", body: "Sign-in, first run, chats, Docks, activity, calls, agents and settings share one quiet visual language." },
      { kind: "new", title: "Bubbles that feel sent", body: "A sent message lifts from the composer and settles; its tick fills as a ring when it is read.", href: "/chats" },
      { kind: "new", title: "Notifications", body: "Mentions, reactions, invites and calls in one list, live over the socket.", href: "/activity" },
      { kind: "fixed", title: "Steadier reconnects", body: "Messages queued offline send in order when you come back, without duplicates." },
    ],
  },
];
