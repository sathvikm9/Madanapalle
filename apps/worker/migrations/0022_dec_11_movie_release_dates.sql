INSERT INTO movie_releases (
  movie_key, movie_title, bms_event_code,
  metadata_provider, metadata_event_code, metadata_movie_url,
  first_tracked_at, first_tracked_date, release_date, source, status,
  verified_at, created_at, updated_at
)
SELECT
  'idupu kayitham', 'Idupu Kayitham', 'ET00526528',
  'bookmyshow', 'ET00526528', 'https://in.bookmyshow.com/movies/madanapalle/idupu-kayitham/ET00526528',
  COALESCE((SELECT MIN(start_at) FROM bms_testing_shows WHERE lower(trim(movie_title))='idupu kayitham'), '2026-12-11T00:00:00.000Z'),
  '2026-12-11', '2026-12-11', 'bookmyshow', 'verified',
  CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
ON CONFLICT(movie_key) DO UPDATE SET
  movie_title=excluded.movie_title, bms_event_code=excluded.bms_event_code,
  metadata_provider=excluded.metadata_provider, metadata_event_code=excluded.metadata_event_code,
  metadata_movie_url=excluded.metadata_movie_url, release_date=excluded.release_date,
  source=excluded.source, status='verified', verified_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP;

INSERT INTO movie_releases (
  movie_key, movie_title, bms_event_code,
  metadata_provider, metadata_event_code, first_tracked_at, first_tracked_date,
  release_date, source, status, verified_at, created_at, updated_at
)
SELECT
  'metro lover', 'Metro Lover', 'ET00526534',
  'bookmyshow', 'ET00526534',
  COALESCE((SELECT MIN(start_at) FROM bms_testing_shows WHERE lower(trim(movie_title))='metro lover'), '2026-12-11T00:00:00.000Z'),
  '2026-12-11',
  '2026-12-11', 'bookmyshow', 'verified', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
ON CONFLICT(movie_key) DO UPDATE SET
  movie_title=excluded.movie_title, bms_event_code=excluded.bms_event_code,
  metadata_provider=excluded.metadata_provider, metadata_event_code=excluded.metadata_event_code,
  release_date=excluded.release_date, source=excluded.source, status='verified',
  verified_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP;

INSERT INTO movie_releases (
  movie_key, movie_title,
  metadata_provider, metadata_event_code, metadata_movie_url,
  first_tracked_at, first_tracked_date, release_date, source, status,
  verified_at, created_at, updated_at
)
SELECT
  'mr bhaarath', 'Mr. Bhaarath',
  'district', 'MV229748', 'https://www.district.in/movies/mr-bhaarath-movie-tickets-in--MV229748',
  COALESCE((SELECT MIN(start_at) FROM bms_testing_shows WHERE lower(trim(movie_title)) IN ('mr. bhaarath','mr bhaarath')), '2026-12-11T00:00:00.000Z'),
  '2026-12-11', '2026-12-11', 'district', 'verified',
  CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
ON CONFLICT(movie_key) DO UPDATE SET
  movie_title=excluded.movie_title, metadata_provider=excluded.metadata_provider,
  metadata_event_code=excluded.metadata_event_code, metadata_movie_url=excluded.metadata_movie_url,
  release_date=excluded.release_date, source=excluded.source, status='verified',
  verified_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP;

INSERT INTO movie_releases (
  movie_key, movie_title,
  metadata_provider, metadata_event_code, metadata_movie_url,
  first_tracked_at, first_tracked_date, release_date, source, status,
  verified_at, created_at, updated_at
)
SELECT
  'oo torture prema', 'Oo Torture Prema',
  'district', 'MV242445', 'https://www.district.in/movies/oo-torture-prema-movie-tickets-in--MV242445',
  COALESCE((SELECT MIN(start_at) FROM bms_testing_shows WHERE lower(trim(movie_title))='oo torture prema'), '2026-12-11T00:00:00.000Z'),
  '2026-12-11', '2026-12-11', 'district', 'verified',
  CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
ON CONFLICT(movie_key) DO UPDATE SET
  movie_title=excluded.movie_title, metadata_provider=excluded.metadata_provider,
  metadata_event_code=excluded.metadata_event_code, metadata_movie_url=excluded.metadata_movie_url,
  release_date=excluded.release_date, source=excluded.source, status='verified',
  verified_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP;

PRAGMA optimize;
