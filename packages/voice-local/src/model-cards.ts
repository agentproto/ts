import type { ModelCard } from "./card.js"

/**
 * Gradium Phonon 40m French, from Hugging Face.
 * Source: https://huggingface.co/gradium/phonon-40m-fr (read 2026-12-31).
 * Voices: https://huggingface.co/gradium/phonon-voices (French section).
 */
export const PHONON_40M_FR: ModelCard = {
  id: "gradium/phonon-40m-fr",
  engine: "ptts",
  languages: ["fr"],
  voices: [
    { label: "Noémie", gender: "female", id: "FXxJ9mANRq6BCTX5" },
    { label: "Coralie", gender: "female", id: "ZeSg853xFACESHHI" },
    { label: "Tiphaine", gender: "female", id: "0fvH6XAKvA748v2v" },
    { label: "Maëlys", gender: "female", id: "s048cR1l2Jmu4k3B" },
    { label: "Orianne", gender: "female", id: "TUk4X11S6UytB3G6" },
    { label: "Solène", gender: "female", id: "YhIHaAfQ0cQPDV9R" },
    { label: "Ninon", gender: "female", id: "qtPlUYAZ4EJDuWMm" },
    { label: "Lilou", gender: "female", id: "4iKxBtHBRzr1YOph" },
    { label: "Hélène", gender: "female", id: "Vvakv7iWZCUrBooR" },
    { label: "Augustin", gender: "male", id: "Tek4tJXiX6_yvXq7" },
    { label: "Arnaud", gender: "male", id: "aXMVwiUhITMrwPzd" },
    { label: "Jules", gender: "male", id: "YKeBw3OV1RgpdhLh" },
    { label: "Baptiste", gender: "male", id: "rqqeErpASHVQXHDd" },
    { label: "Lucien", gender: "male", id: "LIv4NaG8ay4Mhqtd" },
    { label: "Marius", gender: "male", id: "biuhvu17TxVKOcyy" },
  ],
  license: "CC-BY-NC-4.0",
  downloadSizeMb: 74.6,
  sourceUrl: "https://huggingface.co/gradium/phonon-40m-fr",
  gated: true,
  sampleRate: 24_000,
  numberNormalization: {
    enabled: true,
    mode: "language",
    description:
      "The engine spells out numbers, currency, dates, emails and units for the selected synthesis language (fr for this model).",
  },
}
