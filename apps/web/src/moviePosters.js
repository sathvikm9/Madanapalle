import { movieTitleKey } from "@skct/core";

// Older catalog responses and demo movies have titles but no event IDs.
// Only use exact, normalized matches so sequels don't inherit the original art.
const knownEvents = new Map([
  ["418", "ET00509047"],
  ["Aadarsha Kutumbam House No: 47 (AK 47)", "ET00475942"],
  ["Aakasamlo Oka Tara", "ET00482388"],
  ["Alias Rukmini", "ET00521603"],
  ["Anakapalli", "ET00510088"],
  ["Avengers Endgame: Encore", "ET00514535"],
  ["Awarapan 2", "ET00439318"],
  ["Bethlehem Kudumba Unit", "ET00515244"],
  ["Bhogi", "ET00489093"],
  ["Chandramukhi", "ET00301006"],
  ["Chatrapathi", "ET00322950"],
  ["Comrade Kalyan", "ET00519564"],
  ["Cult", "ET00524017"],
  ["Desamuduru", "ET00002682"],
  ["Devara - Part 1", "ET00310216"],
  ["DNK", "ET00521157"],
  ["Dorothy (Telugu)", "ET00519781"],
  ["Eetha", "ET00502500"],
  ["ENE Repeat", "ET00506990"],
  ["Epic", "ET00515338"],
  ["G.O.A.T", "ET00476213"],
  ["Happy Journey", "ET00508816"],
  ["Hey Kannamma", "ET00526418"],
  ["High", "ET00524564"],
  ["Hushar Pittalu", "ET00508769"],
  ["I'm Game", "ET00511702"],
  ["Idupu Kayitham", "ET00526528"],
  ["Irumudi", "ET00487933"],
  ["Jailer 2", "ET00518675"],
  ["Mahendragiri Varahi", "ET00434922"],
  ["Mandaadi", "ET00514261"],
  ["Metro Lover", "ET00526534"],
  ["Mirzapur: The Movie", "ET00510304"],
  ["Mr. Bhaarath", "ET00509728"],
  ["Nanna Kutty", "ET00526417"],
  ["O.M: Operation Mole", "ET00504904"],
  ["Panjaa", "ET00008132"],
  ["Premane Oorilo", "ET00518078"],
  ["Ramayana", "ET00518312"],
  ["Ramba Oorvasi Menaka", "ET00509671"],
  ["Ranabaali", "ET00483565"],
  ["Resident Evil", "ET00498185"],
  ["Romanchakam", "ET00514473"],
  ["Sardar 2", "ET00440191"],
  ["Scene", "ET00525065"],
  ["Seethannapetagate", "ET00526451"],
  ["Shankar Dada MBBS", "ET00374369"],
  ["Sigma", "ET00506233"],
  ["Summer Holidays", "ET00524282"],
  ["The Paradise", "ET00436621"],
  ["Thella Kaagitham", "ET00518692"],
  ["Toxic: A Fairy Tale for Grown-ups", "ET00379307"],
  ["Train (Telugu)", "ET00526574"],
  ["Varsham (Telugu)", "ET00312314"],
  ["Vishwanath and Sons", "ET00510230"],
  ["Vrushakarma", "ET00472260"]
].map(([title, code]) => [movieTitleKey(title), code]));

// District movie IDs don't encode the poster filename.
const districtPosters = new Map([
  ["Don't Trouble the Trouble", "_Poster-7e11a9f0-7ea0-11f1-b643-5bca1f306a1b.jpg"],
  ["Hanuman Ansh", "Hanuman-Ansh-3199a900-6975-11f1-a51b-91d242246b61.jpg"],
  ["Itllu Arjuna", "ittlu-arjun-6295f3d0-d84a-11f1-9fac-5da58c48cdb6.jpg"],
  ["Mahasakthi", "mahasahthi--d38e02a0-cdda-11f1-9a65-ad3df36c46ee.jpg"],
  ["Oo Torture Prema", "oo-torture-prema--2b5bdac0-f2f7-11f1-96ee-6b04c3ef0e9c.jpg"]
].map(([title, file]) => [movieTitleKey(title), file]));

// Landscape release art is distinct from the portrait, not a crop of it.
const districtBanners = new Map([
  ["418", "418-hori-1d51c850-b02a-11f1-8ba7-933cdf89c1a9.jpg"],
  ["Aadarsha Kutumbam House No: 47 (AK 47)", "aadrsha-868f1b40-d115-11f1-b360-8bec5e5df96b.jpg"],
  ["Aakasamlo Oka Tara", "aot-cover-41db3640-e4a8-11f1-b85a-6dcc6fa9d9d5.jpg"],
  ["Alias Rukmini", "Alias-Rukmini1-a4d404c0-8f2b-11f1-a22f-4187574c1402.jpg"],
  ["Anakapalli", "anakaaplali-hori-0a0d0860-c55e-11f1-9dea-f56b523e2478.jpg"],
  ["Avengers Endgame: Encore", "_Horizontal_Poster2-aa0c81c0-a109-11f1-9780-5184373a97d0.jpg"],
  ["Awarapan 2", "awarapan-2-cover-995507b0-9233-11f1-8803-49f5e14fa4f9.jpg"],
  ["Bethlehem Kudumba Unit", "Bethlehem-Kudumba-Unit.-hoir-7ebb44f0-a543-11f1-9334-f3669c845c1f.jpg"],
  ["Bhogi", "Bhogi_Horizontal_Poster2-a74a6ba0-c0b2-11f1-8a20-e9393ed0fe99.jpg"],
  ["Chandramukhi", "chander-hori-2e935bc0-f20a-11f1-8b02-5b6150e5c086.jpg"],
  ["Chatrapathi", "chtrapathi-hori-76c0d0c0-c605-11f1-a4e6-6561b9f9cb9e.jpg"],
  ["Comrade Kalyan", "_Horizontal_Poster2%20(3)-bdaf36e0-9eb2-11f1-a863-6f3625423d66.jpg"],
  ["Cult", "cult-ee672bd0-b64a-11f1-aef7-67fbb9b5401a.jpg"],
  ["Desamuduru", "deshu-hori-f21d4510-e715-11f1-ac5d-0f729ecaca65.jpg"],
  ["Devara - Part 1", "devara-ce2775b0-2743-11f0-b426-a50671acfc24.jpg"],
  ["DNK", "DNK-hori-86a91e20-de56-11f1-91c7-a33a8fb9d209.jpg"],
  ["Don't Trouble the Trouble", "_Horizontal_Poster2-7fc30370-7ea0-11f1-bf8c-c338bf00fe22.jpg"],
  ["Dorothy (Telugu)", "_Horizontal_Poster2-a8830a10-908b-11f1-bbe8-fb09974c4f05.jpg"],
  ["Eetha", "Eetha_Horizontal_Poster2-847d3f70-7063-11f1-9471-3bdbf61c8716.jpg"],
  ["ENE Repeat", "ENE-hori-9fc1fde0-df29-11f1-832b-f395af77baac.jpg"],
  ["Epic", "epic-hori-19f40fa0-ab4e-11f1-a91a-e7f029f507cc.jpg"],
  ["G.O.A.T", "Horizontal-Goat_Hor-5eb42260-0b0d-11f1-8143-13d914657fd1.jpg"],
  ["Hanuman Ansh", "_Horizontal_Poster2-a502db50-7e74-11f1-8cd3-93ec36446945.jpg"],
  ["Happy Journey", "_Horizontal_Poster2-76de3d10-a114-11f1-80b0-5fae2dbfa92b.jpg"],
  ["Hey Kannamma", "hey-hori-944d3700-e252-11f1-93af-77713353362c.jpg"],
  ["High", "high-hori-63cfc650-d99d-11f1-b8b8-85e585488a48.jpg"],
  ["Hushar Pittalu", "_Horizontal_Poster2%20(54)-b0c3ba40-871b-11f1-a6b7-1158ed3b5e9c.jpg"],
  ["I'm Game", "Im-game-aa6c9770-8ca2-11f1-a566-8fb5a222d236.jpg"],
  ["Idupu Kayitham", "idupu-kayityam-2-b177ca90-df58-11f1-832b-f395af77baac.jpg"],
  ["Irumudi", "Irumudi_Horii-554a2030-5f36-11f1-89d2-b36746ab91e1.jpg"],
  ["Itllu Arjuna", "ittlu-arjuna-hori-65c7f9e0-d84a-11f1-9fac-5da58c48cdb6.jpg"],
  ["Jailer 2", "jailer-2-hori%20(2)-b0254f30-c6c8-11f1-82ae-012351409106.jpg"],
  ["Mahasakthi", "mahsahti-hori-dce5d350-cdda-11f1-9cf9-f348166df880.jpg"],
  ["Mahendragiri Varahi", "mahendragiri-varahi--hoiri-7ea047d0-63e5-11f1-a40a-0b97aa7555ef.jpg"],
  ["Mandaadi", "horizontal-madaadi-a5fae2f0-b024-11f1-8ba7-933cdf89c1a9.jpg"],
  ["Metro Lover", "metro-hori-e8718130-eeda-11f1-b02d-951a9db43532.jpg"],
  ["Mirzapur: The Movie", "_Horizontal_Poster2-cedc0d80-961a-11f1-8483-eb84b060bac3.jpg"],
  ["Mr. Bhaarath", "mr-bharrrat--e4526d20-ef08-11f1-92da-d32b24cdd14c.jpg"],
  ["Nanna Kutty", "nana-hoir-ca358a20-e8bf-11f1-8fb7-25c314e189a1.jpg"],
  ["O.M: Operation Mole", "om-hori-b713b6c0-e03f-11f1-85d7-7788137cbc61.jpg"],
  ["Oo Torture Prema", "oo-tourute-hoori-2e56a430-f2f7-11f1-bf83-d3cabf4b8765.jpg"],
  ["Panjaa", "_Horizontal_Poster2-994db510-a123-11f1-89a6-a58aa5932a16.jpg"],
  ["Premane Oorilo", "love-cover-9ee3a240-b32b-11f1-89fc-7dec3ae7b056.jpg"],
  ["Ramayana", "ramyana-hori%20(1)-b4ca3820-d45b-11f1-942a-5393abd68163.jpg"],
  ["Ramba Oorvasi Menaka", "_Horizontal_Poster2-3220ad10-78fc-11f1-abda-6f72461935f1.jpg"],
  ["Ranabaali", "ranabaali-5e17f640-c7b6-11f1-98f6-ad88551fff92.jpg"],
  ["Resident Evil", "Resident-Evil_Horizontal_Poster2-af2c36d0-4850-11f1-ae93-11b250c87b8a.jpg"],
  ["Romanchakam", "_Horizontal_Poster2-c38bba60-a09d-11f1-88d7-5912bc41d4f0.jpg"],
  ["Sardar 2", "_Horizontal_Poster2%20(27)-04ee3cb0-add4-11f1-8e82-ed5f82bec852.jpg"],
  ["Scene", "scene-hori-6ada7500-d824-11f1-b72f-d3d05a23c711.jpg"],
  ["Seethannapetagate", "seetha-517bfbc0-ed81-11f1-9b62-6db457a91eda.jpg"],
  ["Shankar Dada MBBS", "_Horizontal_Poster2-6a6558c0-6a0a-11f1-b69f-77e68773397a.jpg"],
  ["Sigma", "Sigma-a6429f80-e08d-11f0-a556-e9356f2c9461.jpg"],
  ["Summer Holidays", "summer-holidays-hori-ed89eaf0-d6a6-11f1-8a47-f19196cf5d39.jpg"],
  ["The Paradise", "The-Paradise_Horizontal_Poster2-bcd1d7e0-75d8-11f0-bf18-ef07befd2b97.jpg"],
  ["Thella Kaagitham", "_Horizontal_Poster2-146088a0-b730-11f1-923e-55ef90e41ebb.jpg"],
  ["Toxic: A Fairy Tale for Grown-ups", "toxic-hoir-879d1e40-9c6f-11f1-b369-e944f7202c86.jpg"],
  ["Train (Telugu)", "train-hori-decf9b40-eef2-11f1-acbb-d5e24318f0ba.jpg"],
  ["Varsham (Telugu)", "HORIZONTAL%20Varsham-(2004)%20(1)-31f79430-3329-11f0-aa9f-8fefdb33bbbf.jpg"],
  ["Vishwanath and Sons", "_Horizontal_Vishwanath-and-Sons-6f8dcc60-21e4-11f1-80e5-ff240b62edfc.jpg"],
  ["Vrushakarma", "Vrushakarma_Horizontal_Poster2-e0723700-1883-11f1-8975-23b53556260b.jpg"]
].map(([title, file]) => [movieTitleKey(title), file]));

export function movieBannerUrl(title, districtBanner) {
  const file = districtBanner || districtBanners.get(movieTitleKey(title));
  return file ? `https://cdn.district.in/movies-assets/images/cinema/${file}?im=Resize,width=720` : null;
}

export function moviePosterUrl(title, bmsEventCode, districtPoster) {
  const key = movieTitleKey(title);
  const code = /^ET\d+$/.test(bmsEventCode) ? bmsEventCode : knownEvents.get(key);
  if (code) return `https://in.bmscdn.com/events/moviecard/${code}.jpg`;

  const file = districtPoster || districtPosters.get(key);
  return file ? `https://cdn.district.in/movies-assets/images/cinema/${file}?im=Resize,width=400` : null;
}
