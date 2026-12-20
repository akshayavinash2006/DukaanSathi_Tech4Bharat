-- Sale prices: a scanned customer sale bill keeps the price per unit printed on it, so
-- "Sales this week" on the home page uses what customers actually paid instead of MRP.
-- Safe to run on a database that already has 0001–0012.

-- Null for every other event (stock counts, write-offs, sales told in chat), which stay at MRP.
alter table stock_events add column if not exists unit_price numeric;
alter table stock_events drop constraint if exists stock_events_unit_price_check;
alter table stock_events add constraint stock_events_unit_price_check check (unit_price is null or unit_price >= 0);
