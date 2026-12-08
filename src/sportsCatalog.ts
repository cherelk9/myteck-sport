export type SportCatalogItem = {
  slug: string;
  name: string;
  icon: string;
  group: string;
  supported: boolean;
  genders: string[];
  ageGroups: string[];
  competitions: string[];
  description: string;
};

export const SPORT_CATALOG: SportCatalogItem[] = [
  { slug: "football", name: "Football", icon: "⚽", group: "Sports collectifs", supported: true, genders: ["Hommes", "Femmes", "Mixte"], ageGroups: ["Seniors", "U23", "U20", "U17", "Jeunes"], competitions: ["Premier League", "La Liga", "Bundesliga", "Serie A", "Ligue 1", "Ligue des champions", "Ligue Europa", "Ligue Conférence", "Coupe du monde FIFA", "Coupe d’Afrique des nations (CAN)", "Euro", "Copa América", "Ligue des champions CAF", "Copa Libertadores", "Coupe du monde des clubs", "Gold Cup", "Coupe d’Asie", "Compétitions internationales"], description: "Matchs, championnats, classements, résultats et analyses." },
  { slug: "basketball", name: "Basketball", icon: "🏀", group: "Sports collectifs", supported: true, genders: ["Hommes", "Femmes"], ageGroups: ["Seniors", "U23", "U19", "Jeunes"], competitions: ["NBA", "WNBA", "EuroLeague", "Compétitions internationales"], description: "Calendriers, scores en direct, classements et statistiques selon les compétitions disponibles." },
  { slug: "tennis", name: "Tennis", icon: "🎾", group: "Sports de raquette", supported: true, genders: ["Hommes", "Femmes", "Mixte"], ageGroups: ["Seniors", "Juniors"], competitions: ["Grand Chelem", "ATP", "WTA", "Coupe Davis"], description: "Tournois, tableaux, résultats et statistiques des joueurs." },
  { slug: "cricket", name: "Cricket", icon: "🏏", group: "Sports collectifs", supported: true, genders: ["Hommes", "Femmes"], ageGroups: ["Seniors", "U19"], competitions: ["Tests", "ODI", "T20", "Ligues nationales"], description: "Matchs, formats, scores et compétitions." },
  { slug: "rugby", name: "Rugby", icon: "🏉", group: "Sports collectifs", supported: true, genders: ["Hommes", "Femmes"], ageGroups: ["Seniors", "U20", "U18"], competitions: ["Rugby à XV", "Rugby à 7", "Championnats nationaux"], description: "Calendriers, résultats et scores selon les compétitions disponibles." },
  { slug: "volleyball", name: "Volleyball", icon: "🏐", group: "Sports collectifs", supported: false, genders: ["Hommes", "Femmes"], ageGroups: ["Seniors", "U21", "U19"], competitions: ["Ligue des nations", "Championnats nationaux"], description: "Espace dédié ; fournisseur de scores à connecter." },
  { slug: "handball", name: "Handball", icon: "🤾", group: "Sports collectifs", supported: false, genders: ["Hommes", "Femmes"], ageGroups: ["Seniors", "U21", "U19"], competitions: ["Championnats nationaux", "Compétitions internationales"], description: "Espace dédié ; fournisseur de scores à connecter." },
  { slug: "baseball", name: "Baseball", icon: "⚾", group: "Sports collectifs", supported: true, genders: ["Hommes", "Femmes"], ageGroups: ["Seniors", "Jeunes"], competitions: ["MLB", "Ligues nationales"], description: "Calendriers et scores MLB selon la couverture disponible." },
  { slug: "motorsport", name: "Sports automobiles", icon: "🏎️", group: "Sports mécaniques", supported: true, genders: ["Mixte"], ageGroups: ["Seniors", "Juniors"], competitions: ["Formule 1", "MotoGP", "Rallye", "Endurance"], description: "Calendriers et résultats de Formule 1 ; couverture variable selon les compétitions." },
  { slug: "boxing", name: "Boxe", icon: "🥊", group: "Sports de combat", supported: false, genders: ["Hommes", "Femmes"], ageGroups: ["Professionnels", "Amateurs", "Jeunes"], competitions: ["Poids lourds", "Poids moyens", "Poids légers"], description: "Combats, catégories de poids et palmarès." },
  { slug: "mma", name: "MMA", icon: "🥋", group: "Sports de combat", supported: false, genders: ["Hommes", "Femmes"], ageGroups: ["Professionnels", "Amateurs"], competitions: ["UFC", "PFL", "Organisations internationales"], description: "Événements, catégories et statistiques." },
  { slug: "cycling", name: "Cyclisme", icon: "🚴", group: "Sports individuels", supported: false, genders: ["Hommes", "Femmes"], ageGroups: ["Élite", "U23", "Juniors"], competitions: ["Grand Tours", "Classiques", "Piste", "VTT"], description: "Courses, étapes, équipes et classements." },
  { slug: "athletics", name: "Athlétisme", icon: "🏃", group: "Sports individuels", supported: false, genders: ["Hommes", "Femmes", "Mixte"], ageGroups: ["Seniors", "U20", "U18"], competitions: ["Diamond League", "Championnats du monde", "Jeux olympiques"], description: "Résultats par discipline et records." },
  { slug: "swimming", name: "Natation", icon: "🏊", group: "Sports individuels", supported: false, genders: ["Hommes", "Femmes", "Mixte"], ageGroups: ["Seniors", "Juniors"], competitions: ["Championnats du monde", "Jeux olympiques"], description: "Courses, temps, finales et records." },
  { slug: "golf", name: "Golf", icon: "⛳", group: "Sports individuels", supported: false, genders: ["Hommes", "Femmes"], ageGroups: ["Professionnels", "Amateurs"], competitions: ["PGA Tour", "LPGA", "Majors"], description: "Tournois, cartes et classements." },
  { slug: "hockey", name: "Hockey", icon: "🏒", group: "Sports collectifs", supported: true, genders: ["Hommes", "Femmes"], ageGroups: ["Seniors", "U20"], competitions: ["NHL", "Championnats internationaux"], description: "Calendriers et scores NHL selon la couverture disponible." },
  { slug: "table-tennis", name: "Tennis de table", icon: "🏓", group: "Sports de raquette", supported: false, genders: ["Hommes", "Femmes", "Mixte"], ageGroups: ["Seniors", "Juniors"], competitions: ["WTT", "Championnats du monde"], description: "Matchs, tableaux et classements." },
  { slug: "badminton", name: "Badminton", icon: "🏸", group: "Sports de raquette", supported: false, genders: ["Hommes", "Femmes", "Mixte"], ageGroups: ["Seniors", "Juniors"], competitions: ["BWF World Tour", "Championnats du monde"], description: "Tournois, tableaux et résultats." },
  { slug: "esports", name: "E-sport", icon: "🎮", group: "E-sport", supported: false, genders: ["Mixte"], ageGroups: ["Ouvert"], competitions: ["Jeux et ligues internationales"], description: "Compétitions et résultats ; sources à connecter." },
  { slug: "ski", name: "Sports d'hiver", icon: "⛷️", group: "Sports individuels", supported: false, genders: ["Hommes", "Femmes", "Mixte"], ageGroups: ["Seniors", "Juniors"], competitions: ["Coupe du monde", "Championnats du monde"], description: "Épreuves, temps et classements." }
];

export const TV_SOURCES = [
  { name: "FIFA+", category: "Football", description: "Certaines compétitions et archives diffusées gratuitement selon le pays.", live: true, replay: true, url: "https://www.plus.fifa.com/", availability: "Sélection gratuite · disponibilité géographique variable" },
  { name: "Olympics", category: "Multisport", description: "Événements, replays et contenus olympiques officiels.", live: true, replay: true, url: "https://olympics.com/en/olympic-games/olympic-channel", availability: "Gratuit selon l'événement et le territoire" },
  { name: "RugbyPass TV", category: "Rugby", description: "Sélection de compétitions et contenus de rugby.", live: true, replay: true, url: "https://www.rugbypass.tv/", availability: "Sélection gratuite · droits variables" },
  { name: "World Athletics", category: "Athlétisme", description: "Compétitions, actualités et contenus de la fédération.", live: false, replay: true, url: "https://worldathletics.org/", availability: "Diffusion selon les droits locaux" }
];
