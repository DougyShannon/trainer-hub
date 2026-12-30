-- Pokémon Champions moved from Regulation M-C to M-D, which allows everything M-C did and more.
-- Teams saved for M-C become M-D teams, and each trainer's ladder record carries over.
UPDATE teams SET format = 'gen9championsbssregmd' WHERE format = 'gen9championsbssregmc';
UPDATE teams SET format = 'gen9championsvgc2026regmd' WHERE format = 'gen9championsvgc2026regmc';

-- Added to any M-D record made in the moment between the new site going live and this running.
INSERT INTO battle_results (user_id, format, opponent, wins, losses, first_win_at, updated_at)
SELECT user_id, replace(format, 'regmc', 'regmd'), opponent, wins, losses, first_win_at, updated_at
FROM battle_results
WHERE format IN ('gen9championsbssregmc', 'gen9championsvgc2026regmc')
ON CONFLICT (user_id, format, opponent) DO UPDATE SET
  wins = wins + excluded.wins,
  losses = losses + excluded.losses,
  first_win_at = COALESCE(excluded.first_win_at, first_win_at);
DELETE FROM battle_results WHERE format IN ('gen9championsbssregmc', 'gen9championsvgc2026regmc');
