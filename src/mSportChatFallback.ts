export type MSportChatFallback = {
  answer: string;
  degraded: true;
  model: "M Sports · repli local";
};

/**
 * Graceful no-provider response: return only the report already supplied by the
 * application. Never fabricate a prediction or substitute generated probabilities.
 */
export function buildMSportChatFallback(sport: string, context: string): MSportChatFallback {
  const discipline = String(sport || "multisport").trim().slice(0, 30) || "multisport";
  const report = String(context || "").trim().slice(0, 2500);
  const intro = "Le moteur conversationnel IA de M Sports est temporairement indisponible. Je ne vais pas inventer d’analyse ni de pronostic.";
  const answer = report
    ? intro + "\n\nDonnées locales déjà disponibles pour " + discipline + " :\n\n" + report
    : intro + " Les données et pronostics du modèle local restent consultables dans la page de " + discipline + ". Réessaie lorsque l’un des fournisseurs IA sera de nouveau disponible.";
  return { answer, degraded: true, model: "M Sports · repli local" };
}
