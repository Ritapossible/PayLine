-- When the anchor last changed each payout, by the anchor's own clock (its
-- payout JSON's updated_at). A read older than the one already applied is
-- ignored, so a slow read cannot move a payout back, for example into
-- needs_support after the anchor's operator sent it on.
alter table payouts add column anchor_updated_at timestamptz;
