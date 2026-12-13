import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Users, Gamepad2, Info, LogOut, User as UserIcon,
} from "lucide-react";
import ruleIcon1 from "@/assets/rule-icon/1.png";
import ruleIcon2 from "@/assets/rule-icon/2.png";
import ruleIcon3 from "@/assets/rule-icon/3.png";
import ruleIcon4 from "@/assets/rule-icon/4.png";
import ruleIcon5 from "@/assets/rule-icon/5.png";
import ruleIcon6 from "@/assets/rule-icon/6.png";
import { participantService } from "@/api/services/participant.service";
import type { LobbySessionResponse } from "@/api/types/participant";
import { getSocket, disconnectSocket } from "@/lib/socket";
import {
  clearParticipantSession,
  getParticipantSession,
  saveParticipantSession,
} from "@/lib/participant-session";
import { resolveMediaUrl } from "@/utils/media";
import { isCookAndCreateSlug, resolveGameRoute } from "@/utils/common";
import { toastError } from "@/lib/toast";
import mystery from "@/assets/mystery.jpg";
import investigation from "@/assets/investigation-photos.png";
import mqlogo from "@/assets/mqlogo.png";

const AVATAR_GRADS = [
  "from-pink-500 to-orange-400",
  "from-cyan-400 to-blue-500",
  "from-blue-500 to-indigo-600",
  "from-violet-500 to-purple-600",
  "from-emerald-500 to-teal-600",
];

type LobbySearch = {
  invite_url?: string;
  game?: string;
};

export const Route = createFileRoute("/lobby")({
  validateSearch: (search: Record<string, unknown>): LobbySearch => ({
    invite_url: typeof search.invite_url === "string" ? search.invite_url : undefined,
    game: typeof search.game === "string" ? search.game : undefined,
  }),
  head: () => ({ meta: [{ title: "Lobby — Zoventro" }] }),
  component: LobbyPage,
});

function stripHtml(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .map((s) => s[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase() || "?";
}

function LobbyPage() {
  const navigate = useNavigate();
  const { invite_url: inviteUrl, game: gameSlug } = Route.useSearch();
  const [lobby, setLobby] = useState<LobbySessionResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [devSkipping, setDevSkipping] = useState(false); // DEV: remove before production

  const session = useMemo(() => getParticipantSession(), []);

  const slugCandidate = gameSlug ?? session?.gameSlug ?? lobby?.activity?.slug;
  useEffect(() => {
    if (isCookAndCreateSlug(slugCandidate)) {
      navigate({
        to: "/cookandcreate/lobby",
        search: { invite_url: inviteUrl ?? "", game: slugCandidate ?? "" },
      });
    }
  }, [slugCandidate, inviteUrl, navigate]);

  const fetchLobby = useCallback(async (groupId: string, participantId: string) => {
    const data = await participantService.getLobby(groupId, participantId);
    setLobby(data);
    setCountdown(data.lobby_phase === "lobby_timer" ? data.lobby_countdown_seconds : null);
    return data;
  }, []);

  useEffect(() => {
    if (!session?.groupId) {
      if (inviteUrl) {
        navigate({ to: "/join/$linkToken", params: { linkToken: inviteUrl } });
      } else {
        setLoading(false);
      }
      return;
    }

    if (inviteUrl || gameSlug) {
      saveParticipantSession({
        groupId: session.groupId,
        participantId: session.participantId,
        name: session.name,
        inviteUrl: inviteUrl ?? session.inviteUrl,
        gameSlug: gameSlug ?? session.gameSlug,
      });
    }

    setLoading(true);
    fetchLobby(session.groupId, session.participantId)
      .catch((err) => {
        toastError(err instanceof Error ? err.message : "Could not load lobby.");
      })
      .finally(() => setLoading(false));
  }, [session?.groupId, session?.participantId, inviteUrl, gameSlug, navigate, fetchLobby]);

  useEffect(() => {
    if (!session?.groupId || !session.participantId) return;

    const socket = getSocket();
    const joinLobby = () => {
      socket.emit("join_lobby", {
        groupId: session.groupId,
        participantId: session.participantId,
      });
    };
    joinLobby();

    // Socket.IO reuses the same client Socket across reconnects, so this effect
    // never re-runs on its own and the reconnected socket is NOT in group_${groupId}.
    // Re-join (and refetch the lobby snapshot) on every (re)connect so presence and
    // ready/countdown updates keep flowing after a network blip. `connect` fires on
    // each successful (re)connect.
    const rejoinLobby = () => {
      joinLobby();
      if (session.groupId && session.participantId) {
        fetchLobby(session.groupId, session.participantId).catch(() => undefined);
      }
    };
    socket.on("connect", rejoinLobby);

    const onLobbyUpdated = (payload: LobbySessionResponse) => {
      setLobby(payload);
      setCountdown(payload.lobby_phase === "lobby_timer" ? payload.lobby_countdown_seconds : null);
    };

    socket.on("lobby_updated", onLobbyUpdated);

    return () => {
      socket.off("connect", rejoinLobby);
      socket.off("lobby_updated", onLobbyUpdated);
    };
  }, [session?.groupId, session?.participantId, fetchLobby]);

  useEffect(() => {
    if (countdown === null || countdown <= 0) return;
    const t = setInterval(() => {
      setCountdown((s) => (s !== null && s > 0 ? s - 1 : 0));
    }, 1000);
    return () => clearInterval(t);
  }, [countdown]);

  const slug = gameSlug ?? session?.gameSlug ?? lobby?.activity.slug ?? "detective-mystery";

  // When our LOCAL countdown reaches zero, actively re-poll the server instead of
  // just waiting for the 15s background poll below. The server is the only place
  // that flips the group to "active" and starts the Case Summary timer
  // (buildLobbyPayload's "ready" branch) — without this, the navigation effect
  // below could wait up to 15s (plus any client/server clock drift built up over
  // the full wait) before ever seeing lobby_phase: "ready".
  useEffect(() => {
    if (countdown !== 0) return;
    if (!session?.groupId || !session.participantId) return;
    if (lobby?.lobby_phase === "ready") return;
    let cancelled = false;
    let attempts = 0;
    const poll = () => {
      if (cancelled || attempts >= 15) return;
      attempts += 1;
      fetchLobby(session.groupId, session.participantId)
        .catch(() => undefined)
        .finally(() => {
          if (!cancelled) setTimeout(poll, 800);
        });
    };
    poll();
    return () => {
      cancelled = true;
    };
  }, [countdown, session?.groupId, session?.participantId, fetchLobby, lobby?.lobby_phase]);

  useEffect(() => {
    if (!lobby) return;
    // Navigate only once the SERVER confirms the game has actually started.
    // Navigating off the local countdown alone (dropped below) let a player reach
    // /game before the server had created the Case Summary timer — the game then
    // found no active timer at all and silently skipped straight to Investigation
    // with the clock reading 00:00.
    if (lobby.lobby_phase === "ready") {
      const target = resolveGameRoute(slug);
      navigate({ to: target.to, search: target.search });
    }
  }, [lobby, navigate, slug]);

  useEffect(() => {
    if (!session?.groupId || !session.participantId) return;
    const interval = setInterval(() => {
      fetchLobby(session.groupId, session.participantId).catch(() => undefined);
    }, 15000);
    return () => clearInterval(interval);
  }, [session?.groupId, session?.participantId, fetchLobby]);

  if (!session?.groupId && !inviteUrl) {
    return (
      <div className="min-h-screen bg-purple-900 text-white grid place-items-center p-6">
        <div className="text-center max-w-md">
          <h1 className="text-2xl font-bold">No active lobby session</h1>
          <p className="mt-2 text-sm text-white/70">Join an activity using your invitation link first.</p>
          <Link to="/" className="mt-6 inline-block rounded-full bg-white/10 px-5 py-2 text-sm">
            Go home
          </Link>
        </div>
      </div>
    );
  }

  if (loading || !lobby) {
    return (
      <div className="min-h-screen bg-purple-900 text-white grid place-items-center">
        <p className="text-white/70 animate-pulse">Loading lobby…</p>
      </div>
    );
  }

  const cover = resolveMediaUrl(lobby.activity.cover_image) ?? mystery;
  // The case card prefers the game-level background image (set per game in the
  // admin) and falls back to the activity cover.
  const caseImage = resolveMediaUrl(lobby.game.bg_image) ?? cover;
  const caseTitle = lobby.game.title ?? lobby.activity.title;
  const caseTagline =
    lobby.game.tagline?.trim() ||
    stripHtml(lobby.game.case_summary || "").slice(0, 80) ||
    "Uncover the truth. Catch the culprit.";

  const mm = String(Math.floor((countdown ?? 0) / 60)).padStart(2, "0");
  const ss = String((countdown ?? 0) % 60).padStart(2, "0");
  const slots = Array.from({ length: lobby.group_capacity }, (_, i) => lobby.members[i] ?? null);

  // Rules: prefer admin-authored rules, otherwise derive a full list from the
  // activity settings. Either way each row gets an icon from RULE_ICONS by order.
  const toMin = (secs: number) => Math.max(1, Math.round(secs / 60));
  const s = lobby.settings;
  const derivedRules: React.ReactNode[] =
    lobby.rules.length > 0
      ? lobby.rules.map((r) => r.rule_text)
      : [
          <>The Investigator has <b>{s.max_questions}</b> questions to examine any participant and establish the truth.</>,
          <>Each participant gets {toMin(s.question_response_secs)} minutes to answer.</>,
          <>No answer in time will cost <span className="text-amber-400 font-semibold">-10 points</span>.</>,
          <>Clue Rooms open after {toMin(s.clue_room_unlock_secs)} minutes.</>,
          ...(s.lie_detector_enabled
            ? [<>Use the Lie Detector round wisely to uncover suspicious answers. ({toMin(s.lie_detector_timer_secs)} minute round)</>]
            : []),
          <>Find the culprit before time runs out!</>,
          <>Game Duration: {toMin(s.game_duration_secs)} Minutes</>,
        ];

  const leaveLobby = () => {
    disconnectSocket();
    clearParticipantSession();
    const token = inviteUrl ?? session?.inviteUrl;
    if (token) {
      navigate({ to: "/join/$linkToken", params: { linkToken: token } });
    } else {
      navigate({ to: "/" });
    }
  };

  // DEV / TESTING ONLY — start the game immediately, skipping the lobby countdown.
  // Remove the header button that calls this before production.
  const handleDevNext = async () => {
    if (!session?.groupId || devSkipping) return;
    setDevSkipping(true);
    try {
      await participantService.devAdvance(session.groupId);
      navigate({ to: "/game", search: { game: slug } });
    } catch (err) {
      toastError(err instanceof Error ? err.message : "Could not start the game.");
      setDevSkipping(false);
    }
  };

  const isGroupIncomplete = lobby.lobby_phase === "group_incomplete";
  const timerLabel =
    lobby.lobby_phase === "lobby_timer"
      ? "Session Starts in"
      : lobby.lobby_phase === "before_start"
        ? "Starts at"
        : isGroupIncomplete
          ? "Session"
          : "Joined";
  const timerValue =
    lobby.lobby_phase === "lobby_timer"
      ? `${mm}:${ss}`
      : lobby.lobby_phase === "before_start" && lobby.scheduled_start_label
        ? lobby.scheduled_start_label.split(",").pop()?.trim() ?? "—"
        : isGroupIncomplete
          ? "ENDED"
          : `${lobby.member_count}/${lobby.group_capacity}`;

  return (
    <div className="min-h-screen bg-[#0a0715] text-white">
      <div className="mx-auto max-w-[1400px] px-4 py-5 md:px-8 md:py-7">
        {/* Header */}
        <header className="flex items-center justify-between rounded-2xl border border-white/5 bg-[#100b20]/80 px-5 py-3.5 backdrop-blur">
          <div className="flex items-center gap-2.5">
            <img src={mqlogo} alt="Mystery Quest" className="h-9 w-9 shrink-0 object-contain" />
            <span className="text-lg font-bold tracking-wide">Mystery Quest</span>
          </div>
          <div className="flex items-center gap-3">
            {/* DEV / TESTING ONLY — start the game now. Hidden; handleDevNext kept for local testing. */}
            {false && (
              <button
                type="button"
                onClick={handleDevNext}
                disabled={devSkipping}
                title="Testing: skip the lobby countdown and start the game"
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/40 bg-amber-500/10 px-3 py-1.5 text-sm font-semibold text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
              >
                {devSkipping ? "Starting…" : "Next ⏭"}
              </button>
            )}
            <div className="grid h-9 w-9 place-items-center rounded-full bg-gradient-to-br from-pink-400 to-rose-500 text-xs font-bold">
              {initials(session?.name ?? "You")}
            </div>
            <span className="text-sm text-white/90">{session?.name ?? "Participant"}</span>
          </div>
        </header>

        {/* Top row: badge / case / rules */}
        <main className="mt-6 grid gap-5 lg:grid-cols-[1fr_2fr_1.15fr]">
          <div className="grid place-items-center rounded-3xl p-6 min-h-[380px]">
            <div className="text-center">
              <img
                src={mqlogo}
                alt="Mystery Quest"
                className="mx-auto w-56 max-w-full object-contain drop-shadow-[0_0_45px_rgba(168,85,247,0.45)]"
              />
              <p className="mt-6 text-xs text-white/50"></p>
            </div>
          </div>

          <div className="relative min-h-[380px] overflow-hidden rounded-3xl border border-white/10">
            {/* Fall back to the bundled image if the uploaded cover fails to load,
                so a broken/missing media URL shows the default art, not a blank box. */}
            <img
              src={caseImage || investigation}
              alt=""
              onError={(e) => {
                const img = e.currentTarget;
                if (!img.dataset.fellBack) {
                  img.dataset.fellBack = "1";
                  img.src = investigation;
                }
              }}
              className="absolute inset-0 h-full w-full object-cover"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/25 to-black/40" />
            <div className="relative p-6">
              <div className="inline-block max-w-[80%] rounded-2xl bg-black/45 px-5 py-3.5 backdrop-blur-sm">
                <div className="text-xl font-bold">Case: {caseTitle}</div>
                <div className="mt-0.5 text-sm text-white/75">{caseTagline}</div>
              </div>
            </div>
          </div>

          <div className="flex flex-col rounded-3xl border border-purple-500/15 bg-gradient-to-b from-[#1d1440] to-[#140e2b] p-5 lg:p-6">
            <h3 className="mb-4 text-xl font-bold">Rules</h3>
            <ul className="flex flex-1 flex-col justify-between gap-3">
              {derivedRules.map((rule, i) => (
                <Rule key={i} icon={RULE_ICONS[i % RULE_ICONS.length]}>
                  {rule}
                </Rule>
              ))}
            </ul>
          </div>
        </main>

        {/* Bottom row: group / session status */}
        <section className="mt-5 grid gap-5 lg:grid-cols-2">
          <div className="rounded-3xl border border-purple-500/15 bg-gradient-to-b from-[#1c1440] to-[#140e2b] p-6">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="grid h-11 w-11 place-items-center rounded-2xl bg-purple-500/20">
                  <Users className="h-5 w-5 text-purple-300" />
                </div>
                <h3 className="text-xl font-bold">Your Group &amp; Status</h3>
              </div>
              {lobby.group_name && (
                <span className="shrink-0 rounded-full bg-purple-500/20 px-3.5 py-1.5 text-sm font-bold text-purple-200 ring-1 ring-purple-400/30">
                  {lobby.group_name}
                </span>
              )}
            </div>

            <div className="mt-5 grid grid-cols-3 divide-x divide-white/10 overflow-hidden rounded-2xl border border-white/10 bg-black/20">
              <StatCell label="Group Capacity" value={String(lobby.group_capacity)} />
              <StatCell label="Joined" value={String(lobby.member_count)} />
              <StatCell label="Remaining" value={String(lobby.remaining_slots)} />
            </div>

            <div className="mt-7 flex flex-wrap items-start gap-6">
              {slots.map((member, index) =>
                member ? (
                  <div key={member.id} className="w-[92px] text-center">
                    <div
                      className={`mx-auto grid h-16 w-16 place-items-center rounded-full bg-gradient-to-br ${AVATAR_GRADS[index % AVATAR_GRADS.length]} text-base font-bold ring-2 ring-white/15`}
                    >
                      {member.is_you ? initials(member.name) : member.name.slice(0, 2).toUpperCase()}
                    </div>
                    <div className="mt-2.5 truncate text-sm font-medium">
                      {member.is_you ? `${member.name} (You)` : member.name}
                    </div>
                    <div className="text-xs capitalize text-emerald-400">({member.status})</div>
                  </div>
                ) : (
                  <div key={`empty-${index}`} className="w-[92px] text-center">
                    <div className="mx-auto grid h-16 w-16 place-items-center rounded-full bg-white/5 ring-2 ring-white/10">
                      <UserIcon className="h-7 w-7 text-white/40" />
                    </div>
                    <div className="mt-2.5 text-xs leading-tight text-white/55">Waiting for...</div>
                  </div>
                )
              )}
            </div>
          </div>

          <div className="rounded-3xl border border-purple-500/15 bg-gradient-to-b from-[#1c1440] to-[#140e2b] p-6">
            <div className="flex items-center gap-3">
              <div className="grid h-11 w-11 place-items-center rounded-2xl bg-purple-500/20">
                <Gamepad2 className="h-5 w-5 text-purple-300" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-xl font-bold">Session Status</h3>
                  {isGroupIncomplete && (
                    <span className="rounded-full bg-red-500/15 px-2.5 py-0.5 text-xs font-bold uppercase tracking-wide text-red-400 ring-1 ring-red-500/30">
                      Ended
                    </span>
                  )}
                </div>
                <p className="text-xs text-white/55">Ensure all the participants have joined and groups are complete</p>
              </div>
            </div>

            <div className="mt-5 grid items-stretch gap-4 md:grid-cols-[1fr_auto]">
              <div className="flex gap-3 rounded-2xl border border-white/10 bg-black/20 p-4">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-purple-300" />
                <p className="text-xs leading-relaxed text-white/75">
                  {lobby.lobby_phase === "before_start" && (
                    <>
                      Your group requires exactly {lobby.group_capacity} participants. Scheduled start:{" "}
                      <span className="font-medium text-white">{lobby.scheduled_start_label}</span>. The session will
                      start automatically once all participants have joined at the scheduled time. Please contact your
                      organiser to complete your group.
                    </>
                  )}
                  {lobby.lobby_phase === "waiting_members" && (
                    <>
                      Your group requires exactly {lobby.group_capacity} participants. Share the invite link so{" "}
                      {lobby.remaining_slots} more participant{lobby.remaining_slots === 1 ? "" : "s"} can join before
                      entry closes. Please contact your organiser to complete your group.
                    </>
                  )}
                  {lobby.lobby_phase === "lobby_timer" &&
                    (lobby.remaining_slots === 0 ? (
                      <>
                        Your group is complete! Get ready — the session will begin shortly. Review the case summary
                        carefully once it appears.
                      </>
                    ) : (
                      <>
                        Your group requires exactly {lobby.group_capacity} participants. The session will start
                        automatically once all participants have joined. The timer shows the time remaining until the
                        entry window closes.
                      </>
                    ))}
                  {lobby.lobby_phase === "ready" && <>All participants have joined. Launching the game now…</>}
                  {isGroupIncomplete && (
                    <span className="font-semibold text-red-300">Your group could not be completed. 5 participants are needed for a group.</span>
                  )}
                </p>
              </div>
              <div
                className={`grid min-w-[150px] place-items-center rounded-2xl border p-5 text-center ${
                  isGroupIncomplete
                    ? "border-red-500/40 bg-gradient-to-b from-[#3a1420] to-[#2a0f18]"
                    : "border-purple-500/30 bg-gradient-to-b from-[#2a1a4d] to-[#1a1033]"
                }`}
              >
                <div className="text-xs text-white/70">{timerLabel}</div>
                <div
                  className={`mt-1 font-black tabular-nums ${
                    isGroupIncomplete ? "text-3xl text-red-400" : "text-4xl"
                  }`}
                >
                  {timerValue}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={leaveLobby}
              className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-full bg-gradient-to-r from-[#7c3aed] via-[#a855f7] to-[#e879f9] py-3.5 text-sm font-semibold text-white shadow-[0_8px_30px_-8px_rgba(168,85,247,0.7)] transition-opacity hover:opacity-90"
            >
              <LogOut className="h-4 w-4" /> Leave Lobby
            </button>
          </div>
        </section>

        <p className="mt-8 text-center text-xs text-white/45">
          Powered by <span className="text-white/80">Zoventro</span> · © {new Date().getFullYear()} zoventro.com All Rights Reserved
        </p>
      </div>
    </div>
  );
}

// Custom rule icons (purple line art) mapped to each rule by position:
// question · clock · star · lightbulb · hand · magnifier · (clock reused for the
// derived "Game Duration" 7th row).
const RULE_ICONS: string[] = [ruleIcon1, ruleIcon2, ruleIcon6, ruleIcon3, ruleIcon4, ruleIcon5, ruleIcon2];

function Rule({ icon, children }: { icon: string; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-3">
      <img src={icon} alt="" className="mt-px h-5 w-5 shrink-0 object-contain" />
      <span className="text-[13px] leading-snug text-white/85">{children}</span>
    </li>
  );
}

function StatCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="p-4">
      <div className="text-[11px] text-white/55">{label}</div>
      <div className="mt-1 text-2xl font-bold">{value}</div>
    </div>
  );
}
