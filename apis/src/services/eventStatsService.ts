import type { PoolConnection } from 'mysql2/promise';
import { query } from '../config/db';
import moment from 'moment';

const PLAYERS_PER_GROUP = 5;

export type EventStatsPayload = {
    event_progress: {
        participants_joined: number;
        max_participants: number;
        groups_formed: number;
        max_groups: number;
        remaining_to_form_group: number;
        access_link_clicks: number | null;
    };
    event_status: {
        scheduled_at: string;
        reschedule_cutoff: string;
        is_reschedule_allowed: boolean;
        min_players_per_group: number;
        // True only when the game has actually ended for every group that was
        // formed, i.e. all groups are in a terminal state ('completed' or
        // 'incomplete'). NOTE: organizer_bookings.status === 'completed' means
        // *payment* completed, not event completed, so it cannot be used here.
        is_completed: boolean;
    };
    recent_groups: Array<{
        id: number;
        name: string;
        fill_status: string;
        is_complete: boolean;
    }>;
    recent_participants: Array<{
        name: string;
        email: string;
        joined_at: string | null;
        group_id: number | null;
        group_name: string | null;
    }>;
    participants: Array<{
        id: number;
        name: string;
        email: string;
        joined_at: string | null;
        group_id: number | null;
        group_name: string | null;
    }>;
    groups: Array<{
        id: number;
        name: string;
        team_lead: string | null;
        member_count: number;
        capacity: number;
        status: 'Complete' | 'In Progress' | 'Pending';
        last_updated: string | null;
        members: Array<{ id: number; name: string; initials: string }>;
    }>;
};

function initialsFromName(name: string): string {
    return String(name || '')
        .trim()
        .split(/\s+/)
        .map((s) => s[0])
        .filter(Boolean)
        .slice(0, 2)
        .join('')
        .toUpperCase() || '?';
}

function groupStatus(memberCount: number, playersPerGroup: number): 'Complete' | 'In Progress' | 'Pending' {
    if (memberCount >= playersPerGroup) return 'Complete';
    if (memberCount > 0) return 'In Progress';
    return 'Pending';
}

export type BookingLimits = {
    maxUsers: number;
    maxGroups: number;
    playersPerGroup: number;
};

export async function getBookingLimits(bookingId: number | string): Promise<BookingLimits | null> {
    const [rows] = await query(
        `SELECT p.max_users, p.total_groups, a.group_size
         FROM organizer_bookings ob
         JOIN packages p ON ob.package_id = p.id
         JOIN activities a ON ob.activity_id = a.id
         WHERE ob.id = ?`,
        [bookingId]
    );

    if (rows.length === 0) return null;

    return {
        maxUsers: Number(rows[0].max_users) || 0,
        maxGroups: Number(rows[0].total_groups) || 0,
        // Admin-configured per activity (activities.group_size)
        playersPerGroup: Number(rows[0].group_size) || PLAYERS_PER_GROUP,
    };
}

export async function countVerifiedParticipants(
    bookingId: number | string,
    conn?: PoolConnection
): Promise<number> {
    const sql =
        'SELECT COUNT(*) as total FROM game_participants WHERE booking_id = ? AND email_verified_at IS NOT NULL';
    const params = [bookingId];

    if (conn) {
        const [rows] = (await conn.query(sql, params)) as any;
        return Number(rows[0]?.total ?? 0);
    }

    const [rows] = await query(sql, params);
    return Number(rows[0]?.total ?? 0);
}

export async function isParticipantVerified(
    bookingId: number | string,
    email: string,
    conn?: PoolConnection
): Promise<boolean> {
    const normalizedEmail = String(email).trim().toLowerCase();
    const sql =
        'SELECT id FROM game_participants WHERE booking_id = ? AND LOWER(email) = ? AND email_verified_at IS NOT NULL LIMIT 1';
    const params = [bookingId, normalizedEmail];

    if (conn) {
        const [rows] = (await conn.query(sql, params)) as any;
        return rows.length > 0;
    }

    const [rows] = await query(sql, params);
    return rows.length > 0;
}

export async function assertCanJoinBooking(
    bookingId: number | string,
    email: string,
    conn?: PoolConnection
): Promise<BookingLimits> {
    const limits = await getBookingLimits(bookingId);
    if (!limits) {
        throw new Error('Booking not found');
    }

    if (limits.maxUsers <= 0) {
        return limits;
    }

    const alreadyVerified = await isParticipantVerified(bookingId, email, conn);
    if (alreadyVerified) {
        return limits;
    }

    const verifiedCount = await countVerifiedParticipants(bookingId, conn);
    if (verifiedCount >= limits.maxUsers) {
        const err = new Error(
            `Join limit reached. This package allows a maximum of ${limits.maxUsers} participants.`
        );
        (err as any).statusCode = 403;
        throw err;
    }

    return limits;
}

export async function buildEventStats(bookingId: number | string): Promise<EventStatsPayload | null> {
    const [bookingRows] = await query(
        `SELECT
            ob.id, ob.link_clicks, ob.scheduled_date, ob.scheduled_time, ob.is_rescheduled,
            p.max_users, p.total_groups, a.group_size, a.lobby_wait_secs
         FROM organizer_bookings ob
         JOIN packages p ON ob.package_id = p.id
         JOIN activities a ON ob.activity_id = a.id
         WHERE ob.id = ?`,
        [bookingId]
    );

    if (bookingRows.length === 0) return null;

    const booking = bookingRows[0];
    const maxParticipants = Number(booking.max_users) || 0;
    const maxGroups = Number(booking.total_groups) || 0;
    const playersPerGroup = Number(booking.group_size) || PLAYERS_PER_GROUP;

    const totalJoined = await countVerifiedParticipants(bookingId);

    const [groupRows] = await query(
        `SELECT
            g.id, g.group_name, g.status, g.purged_at,
            (SELECT COUNT(*) FROM game_participants
             WHERE group_id = g.id AND email_verified_at IS NOT NULL) as member_count
         FROM game_groups g
         WHERE g.booking_id = ?
         ORDER BY g.id ASC`,
        [bookingId]
    );

    const groupsFormed = groupRows.filter((g: any) => Number(g.member_count) === playersPerGroup).length;

    // The event is only "completed" once the actual game has ended for every
    // group that exists — i.e. each group is in a terminal status. While any
    // group is still 'waiting' or 'active' (timer running), the event is live.
    // This replaces the old time-window inference (scheduled start + duration)
    // that flagged completion while a group was still playing.
    //
    // A PURGED group (purged_at set) also counts as ended: retention only purges
    // a booking after its results window has closed, and it purges EVERY group —
    // including ones that never reached a terminal status (e.g. a group that
    // stayed 'waiting' because players never filled it). Without this, such a
    // purged-but-'waiting' group would drag is_completed back to false an hour
    // after the event, wrongly flipping the dashboard from "Event Ended" to
    // "Event Started". purged_at is the durable proof the event is over.
    const TERMINAL_GROUP_STATUSES = new Set(['completed', 'incomplete']);
    const endedGroupCount = (groupRows as any[]).filter((g) =>
        TERMINAL_GROUP_STATUSES.has(String(g.status)) || g.purged_at != null
    ).length;
    const allGroupsEnded = groupRows.length > 0 && endedGroupCount === groupRows.length;

    // An event that nobody ever joined also ends. No group row exists until a
    // participant joins, so a never-joined booking has ZERO groups and the
    // group-based check above can never flag it completed — it would sit on
    // "Event Started" forever once its scheduled time passed. Treat it as ended
    // once it has clearly expired: its scheduled start + lobby wait + the 1-hour
    // retention window has elapsed AND no group is currently live (waiting/active
    // and not yet purged). This is the SAME moment retention deletes the booking's
    // login codes, so the badge and the cleanup stay in lockstep. Gating on the
    // full window (not just the start) avoids a false "ended" while players are
    // still arriving right after the scheduled start.
    const RETENTION_WINDOW_HOURS = 1;
    const lobbyWaitSecs = Number(booking.lobby_wait_secs) || 900;
    const expiryAt = moment(
        `${booking.scheduled_date} ${booking.scheduled_time}`,
        'YYYY-MM-DD HH:mm:ss'
    )
        .add(lobbyWaitSecs, 'seconds')
        .add(RETENTION_WINDOW_HOURS, 'hours');
    const hasLiveGroup = (groupRows as any[]).some(
        (g) => !TERMINAL_GROUP_STATUSES.has(String(g.status)) && g.purged_at == null
    );
    const isExpiredWithoutPlay = !hasLiveGroup && moment().isSameOrAfter(expiryAt);

    const isEventCompleted = allGroupsEnded || isExpiredWithoutPlay;

    const currentIncompleteGroup = groupRows.find(
        (g: any) => Number(g.member_count) > 0 && Number(g.member_count) < playersPerGroup
    );
    const membersInIncompleteGroup = currentIncompleteGroup
        ? Number(currentIncompleteGroup.member_count)
        : 0;
    const remainingToFormGroup =
        membersInIncompleteGroup > 0 ? playersPerGroup - membersInIncompleteGroup : 0;

    const eventStart = moment(
        `${booking.scheduled_date} ${booking.scheduled_time}`,
        'YYYY-MM-DD HH:mm:ss'
    );
    const cutoffTime = moment(eventStart).subtract(1, 'hour');

    const [allParticipants] = await query(
        `SELECT
            p.id, p.name, p.email,
            p.email_verified_at as joined_at,
            p.group_id,
            g.group_name,
            (SELECT code FROM participant_login_codes WHERE participant_id = p.id LIMIT 1) AS login_code
         FROM game_participants p
         LEFT JOIN game_groups g ON p.group_id = g.id
         WHERE p.booking_id = ? AND p.email_verified_at IS NOT NULL
         ORDER BY p.email_verified_at DESC`,
        [bookingId]
    );

    const recentParticipants = (allParticipants as any[]).slice(0, 20);

    const groupsList = [];
    for (const g of groupRows as any[]) {
        const [memberRows] = await query(
            `SELECT id, name, email_verified_at
             FROM game_participants
             WHERE group_id = ? AND email_verified_at IS NOT NULL
             ORDER BY email_verified_at ASC`,
            [g.id]
        );

        const members = (memberRows as any[]).map((m) => ({
            id: m.id,
            name: m.name,
            initials: initialsFromName(m.name),
        }));

        const memberCount = members.length;
        const lastMember = (memberRows as any[])[memberRows.length - 1];
        const lastUpdated = lastMember?.email_verified_at ?? g.updated_at ?? g.created_at ?? null;

        groupsList.push({
            id: g.id,
            name: g.group_name,
            team_lead: members[0]?.name ?? null,
            member_count: memberCount,
            capacity: playersPerGroup,
            status: groupStatus(memberCount, playersPerGroup),
            last_updated: lastUpdated,
            members,
        });
    }

    return {
        event_progress: {
            participants_joined: totalJoined,
            max_participants: maxParticipants,
            groups_formed: groupsFormed,
            max_groups: maxGroups,
            remaining_to_form_group: remainingToFormGroup,
            access_link_clicks: booking.link_clicks ?? 0,
        },
        event_status: {
            scheduled_at: `${booking.scheduled_date} ${booking.scheduled_time}`,
            reschedule_cutoff: cutoffTime.format('DD MMM YYYY, hh:mm A'),
            is_reschedule_allowed: !booking.is_rescheduled && moment().isBefore(cutoffTime),
            min_players_per_group: playersPerGroup,
            is_completed: isEventCompleted,
        },
        recent_groups: groupRows.slice(-10).map((g: any) => ({
            id: g.id,
            name: g.group_name,
            fill_status: `${g.member_count}/${playersPerGroup}`,
            is_complete: Number(g.member_count) === playersPerGroup,
        })),
        recent_participants: recentParticipants,
        participants: (allParticipants as any[]).map((p) => ({
            id: p.id,
            name: p.name,
            email: p.email,
            login_code: p.login_code ?? null,
            joined_at: p.joined_at,
            group_id: p.group_id ?? null,
            group_name: p.group_name,
        })),
        groups: groupsList,
    };
}

export async function emitEventStatsUpdate(io: any, bookingId: number | string): Promise<void> {
    if (!io) return;
    const stats = await buildEventStats(bookingId);
    if (stats) {
        io.to(`organizer_${bookingId}`).emit('event_stats_updated', stats);
    }
}
