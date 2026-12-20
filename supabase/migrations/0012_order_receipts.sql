-- Order receipts: after approving an order, the owner taps "Add to stock" when it arrives.
-- Safe to run on a database that already has 0001–0011.

-- When the owner answered "did this order arrive?", and whether the goods were added to stock
-- ('added') or the prompt was dismissed without adding anything ('skipped').
alter table orders add column if not exists received_at timestamptz;
alter table orders add column if not exists receipt text;
alter table orders drop constraint if exists orders_receipt_check;
alter table orders add constraint orders_receipt_check check (receipt is null or receipt in ('added', 'skipped'));

-- Orders approved before this migration have already been stocked by scanning their bills,
-- so don't ask about them.
update orders set received_at = coalesce(decided_at, created_at), receipt = 'skipped'
where status = 'approved' and received_at is null;
