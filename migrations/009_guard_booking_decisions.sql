-- Validate new decisions without rewriting historical bookings that need manual repair.
CREATE FUNCTION guard_booking_decision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM bookings WHERE id = NEW.booking_id FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM booking_activities
    WHERE booking_id = NEW.booking_id AND (
      type IN ('decline', 'cancel', 'handover', 'return_confirmed', 'settle')
      OR (type = 'accept' AND NEW.type IN ('accept', 'decline'))
    )
  ) THEN
    RAISE EXCEPTION 'Decision % conflicts with history for booking %', NEW.type, NEW.booking_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER guard_booking_decision BEFORE INSERT ON booking_activities
FOR EACH ROW WHEN (NEW.type IN ('accept', 'decline', 'cancel'))
EXECUTE FUNCTION guard_booking_decision();
