-- Columns, indexes and checks that came after the first release. All of it is
-- harmless on a fresh install.
--
-- The bot remembers which files it applied by their name, so the names stay.

ALTER TABLE discord_tracked_servers ADD COLUMN IF NOT EXISTS server_group VARCHAR(60);
ALTER TABLE discord_tracked_servers ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE discord_counter_channels ADD COLUMN IF NOT EXISTS server_group VARCHAR(60);
ALTER TABLE discord_status_messages ADD COLUMN IF NOT EXISTS server_group VARCHAR(60);
ALTER TABLE discord_guilds ADD COLUMN IF NOT EXISTS timezone VARCHAR(64) NOT NULL DEFAULT 'UTC';

-- Indexes on the columns just added. They live here rather than in 001 because
-- 001 also runs against installations where these columns do not yet exist.
CREATE INDEX IF NOT EXISTS idx_discord_tracked_servers_group
    ON discord_tracked_servers (guild_id, server_group) WHERE server_group IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_discord_tracked_servers_sort
    ON discord_tracked_servers (guild_id, sort_order, created_at);

-- last_state holds a hashed map fingerprint, which needs more than 32 chars.
ALTER TABLE discord_alerts ALTER COLUMN last_state TYPE VARCHAR(64);

-- 'empty' and 'uptime' were added with the report and uptime features.
ALTER TABLE discord_alerts DROP CONSTRAINT IF EXISTS discord_alerts_type_check;
ALTER TABLE discord_alerts ADD CONSTRAINT discord_alerts_type_check
    CHECK (alert_type IN ('offline', 'online', 'players_above', 'players_below', 'full', 'empty', 'map_change'));

ALTER TABLE discord_status_messages DROP CONSTRAINT IF EXISTS discord_status_messages_mode_check;
ALTER TABLE discord_status_messages ADD CONSTRAINT discord_status_messages_mode_check
    CHECK (mode IN ('status', 'graph', 'list', 'uptime'));
