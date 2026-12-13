-- Optional CDN filenames from the existing District schedule.
ALTER TABLE movie_releases ADD COLUMN district_poster TEXT;
ALTER TABLE movie_releases ADD COLUMN district_banner TEXT;
