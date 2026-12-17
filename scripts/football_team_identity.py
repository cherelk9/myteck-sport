"""Football team identity shared by training and TypeScript inference."""
import re
import unicodedata

TEAM_ALIASES = {
    "man city": "manchester city", "manchester city": "manchester city",
    "man utd": "manchester united", "man united": "manchester united", "manchester united": "manchester united",
    "barca": "barcelona", "barcelona": "barcelona",
    "real madrid": "real madrid", "real madrid cf": "real madrid",
    "atletico madrid": "atletico madrid", "atletico de madrid": "atletico madrid",
    "psg": "paris saint germain", "paris sg": "paris saint germain", "paris saint germain": "paris saint germain",
    "bayern": "bayern munich", "bayern munich": "bayern munich",
    "dortmund": "borussia dortmund", "borussia dortmund": "borussia dortmund",
    "leverkusen": "bayer leverkusen", "bayer leverkusen": "bayer leverkusen",
    "juve": "juventus", "juventus": "juventus",
    "milan": "ac milan", "ac milan": "ac milan",
    "inter": "inter milan", "inter milan": "inter milan", "internazionale": "inter milan",
    "napoli": "napoli", "ssc napoli": "napoli",
    "tottenham": "tottenham hotspur", "tottenham hotspur": "tottenham hotspur",
    "newcastle": "newcastle united", "newcastle united": "newcastle united",
    "ajax": "ajax", "afc ajax": "ajax",
    "benfica": "benfica", "sl benfica": "benfica",
    "porto": "porto", "fc porto": "porto",
    "sporting lisbon": "sporting cp", "sporting cp": "sporting cp",
    "marseille": "marseille", "olympique marseille": "marseille",
    "lyon": "lyon", "olympique lyonnais": "lyon",
    "roma": "roma", "as roma": "roma",
}

def team_identity(value: str) -> str:
    """Mirror src/analysis.ts teamIdentity for football training features."""
    normalized = unicodedata.normalize("NFKD", str(value or ""))
    normalized = "".join(char for char in normalized if not unicodedata.combining(char)).lower()
    normalized = re.sub(r"\s*\([a-z]{2,3}\)\s*$", "", normalized)
    normalized = re.sub(r"\b(association football club|football club|afc|fc|cf)\b", " ", normalized)
    normalized = re.sub(r"[^a-z0-9]+", " ", normalized).strip()
    normalized = re.sub(r"\s+", " ", normalized)
    return TEAM_ALIASES.get(normalized, normalized)
