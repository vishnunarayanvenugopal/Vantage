ALTER TABLE food_entries ADD COLUMN writer_version text;
ALTER TABLE food_entries ADD CONSTRAINT known_food_writer
  CHECK (writer_version IN ('1.0.0', '1.1.0')) NOT VALID;
