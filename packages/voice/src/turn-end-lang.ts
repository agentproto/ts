/**
 * The words of "has the speaker really finished", per language, as DATA.
 *
 * The estimator reads these tables and holds no word of its own: a new
 * language is a new entry, not a code change. Entries are matched on
 * normalised text (lower case, no accents, straight apostrophes, hyphens read
 * as spaces), so write them in that form.
 *
 *   links      words a sentence cannot end on: a speaker who stops after one
 *              is mid-sentence ("... and", "... parce que")
 *   fillers    hesitation sounds: stopping after one is a pause to think
 *   thinking   phrases that announce thinking time ("let me think")
 *   endSignals phrases the speaker uses to hand the floor back
 *   closures   phrases that close an answer (a verdict, a hedge, a wrap-up)
 */
export interface TurnEndLanguageData {
  links: readonly string[]
  fillers: readonly string[]
  thinking: readonly string[]
  endSignals: readonly string[]
  closures: readonly string[]
}

export const TURN_END_LANGUAGES: Readonly<Record<string, TurnEndLanguageData>> = {
  fr: {
    links: [
      "et", "ou", "mais", "donc", "alors", "car", "puis", "ensuite", "que", "qui",
      "quoi que", "de", "du", "des", "d'", "a", "au", "aux", "pour", "avec", "sans",
      "dans", "sur", "en", "comme", "quand", "si", "ou", "le", "la", "les", "l'",
      "un", "une", "mon", "ma", "mes", "ce", "cette", "ses", "son", "sa", "notre",
      "nos", "votre", "vos", "je", "j'", "il", "elle", "on", "nous", "vous", "ils",
      "elles", "parce que", "parce qu'", "puisque", "lorsque", "afin de", "afin que",
      "par exemple", "c'est a dire", "c'est", "ce qui", "ce que", "ne", "n'", "se",
      "s'", "y", "qu'", "plus", "tres", "assez", "aussi",
    ],
    fillers: ["euh", "heu", "hum", "hmm", "mmh", "ben", "bah", "eh bien", "bon ben", "enfin"],
    thinking: [
      "laissez moi reflechir", "laissez moi y reflechir", "laissez moi un instant",
      "laissez moi une seconde", "je reflechis", "attendez", "une seconde",
      "un instant", "un moment", "je cherche", "comment dire", "comment vous dire",
      "je ne sais pas comment dire", "bonne question", "excellente question",
      "question difficile", "alors voyons", "voyons voir", "je vais reflechir",
      "laissez moi me rappeler", "il faut que je reflechisse",
    ],
    endSignals: [
      "voila", "c'est tout", "c'est a peu pres tout", "c'est fini", "j'ai fini",
      "j'ai termine", "j'ai fait le tour", "je n'ai rien a ajouter", "c'est ma reponse",
      "fin de ma reponse", "c'est ca", "je vous laisse la parole", "a vous",
      "je vous ecoute", "c'est mon avis", "voila c'est tout", "j'ai dit",
    ],
    closures: [
      "c'est classique", "c'est assez classique", "ca marche", "ca fonctionne",
      "ca s'est bien passe", "ca se passe bien", "ca me plait", "le moment est bon",
      "je ne sais plus", "je ne sais pas", "en fait", "quoi", "je crois", "je pense",
      "ca depend", "c'est simple", "c'est comme ca", "tout simplement", "et c'est tout",
      "en conclusion", "pour conclure", "en resume", "en somme", "au final",
      "voila pourquoi", "c'est pour ca", "c'est la raison", "c'est bien", "sans probleme",
    ],
  },
  en: {
    links: [
      "and", "or", "but", "so", "then", "because", "since", "that", "which", "who",
      "of", "to", "for", "with", "without", "in", "on", "at", "by", "from", "as",
      "when", "if", "where", "while", "the", "a", "an", "my", "our", "your", "their",
      "his", "her", "its", "this", "these", "those", "i", "i'm", "i've", "we", "you",
      "he", "she", "it", "they", "is", "are", "was", "were", "be", "been", "have",
      "has", "had", "do", "does", "did", "not", "also", "like", "such as",
      "for example", "that is", "i mean", "kind of", "sort of", "more", "very",
    ],
    fillers: ["uh", "um", "er", "erm", "hmm", "mm", "well", "so um", "you know", "like"],
    thinking: [
      "let me think", "let me think about", "give me a second", "give me a moment",
      "one second", "one moment", "just a moment", "hold on", "how do i put it",
      "how to put it", "how should i say", "good question", "great question",
      "tough question", "hard question", "let me see", "let me remember",
      "i'm thinking", "i need to think",
    ],
    endSignals: [
      "that's it", "that's all", "that is all", "that's about it", "that's everything",
      "i'm done", "i am done", "i'm finished", "i have finished", "nothing to add",
      "that's my answer", "over to you", "your turn", "i'll stop there",
      "i'll leave it there", "that's the end", "i rest my case", "so yeah that's it",
    ],
    closures: [
      "it works", "that works", "it went well", "it was fine", "i like it",
      "it's classic", "it's pretty standard", "it's simple", "it depends",
      "i don't know", "i guess", "i think", "i believe", "basically",
      "in conclusion", "to conclude", "in short", "to sum up", "in the end",
      "that's why", "that's the reason", "that's how it is", "no problem",
      "and that's it", "you know", "anyway",
    ],
  },
}

/** "fr-FR" -> "fr"; null when the language has no table. */
export function turnEndBaseLanguage(lang?: string | null): string | null {
  const base = String(lang ?? "").toLowerCase().split(/[-_]/)[0]!
  return Object.prototype.hasOwnProperty.call(TURN_END_LANGUAGES, base) ? base : null
}

/** Lower case, no accents, straight apostrophes, hyphens as spaces. */
export function normalizeTurnEndText(text: unknown): string {
  return String(text ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2018\u2019\u02bc`]/g, "'")
    .replace(/-/g, " ")
}
