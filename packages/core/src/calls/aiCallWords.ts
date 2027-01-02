import type { Language } from '../util/languages.js';

/** What the AI on the phone says by itself, in the team's language. Answers come from articles. */
export interface CallWords {
  /** As Twilio names the language, for its ears and its voice. */
  voice: string;
  hello: (business: string) => string;
  more: string;
  wait: string;
  again: string;
  unknown: string;
  person: string;
  message: string;
  times: string;
  key: (key: number, time: string) => string;
  noTimes: string;
  booked: (time: string) => string;
  noted: (time: string) => string;
  bye: string;
  /** Asks for a time; words about a price or a change are left to the articles and the team. */
  wantsTime: RegExp;
  /** Asks for a person, or is angry, beyond what the chat already knows. */
  wantsPerson: RegExp;
  wrongNumber: RegExp;
}

const EN: CallWords = {
  voice: 'en-US',
  hello: (b) =>
    `Hello. You are speaking with the A.I. assistant of ${b}, not with a person. What you say is written down for the team. How can I help? For a person, press 0.`,
  more: 'Is there anything else?',
  wait: 'One moment, please.',
  again: 'Sorry, I did not understand that. Please say it again, or press 0 for a person.',
  unknown: 'I do not have the answer to that. Press 0 for the team, or ask me something else.',
  person: 'I will pass you on to the team.',
  message: 'The team will look at this for you.',
  times: 'These times are free.',
  key: (k, t) => `For ${t}, press ${String(k)}.`,
  noTimes: 'I can not see a free time now. The team will find one with you.',
  booked: (t) => `That is booked for ${t}. You will get an email about it.`,
  noted: (t) => `I have written down ${t}. It is not booked yet. The team will confirm it.`,
  bye: 'Thank you for calling. Goodbye.',
  wantsTime:
    /\b(?:book|schedule|reserve|(?:make|need|want|like|get|have) (?:an? |the )?(?:\w+ )?(?:appointment|booking|visit|reservation))\b/i,
  wantsPerson: /\b(?:operator|receptionist|your boss|call me back|ring me back)\b/i,
  wrongNumber: /\bwrong number\b/i,
};

// shortcut: written by SAM's makers, not yet read by native speakers.
const WORDS: Partial<Record<Language, CallWords>> = {
  en: EN,
  es: {
    voice: 'es-ES',
    hello: (b) =>
      `Hola. Habla con el asistente de inteligencia artificial de ${b}, no con una persona. Lo que diga se anota para el equipo. ¿En qué puedo ayudarle? Para hablar con una persona, pulse 0.`,
    more: '¿Algo más?',
    wait: 'Un momento, por favor.',
    again:
      'Perdone, no le he entendido. Repítalo, por favor, o pulse 0 para hablar con una persona.',
    unknown: 'No tengo la respuesta. Pulse 0 para hablar con el equipo, o pregúnteme otra cosa.',
    person: 'Le paso con el equipo.',
    message: 'El equipo se ocupará de esto.',
    times: 'Estas horas están libres.',
    key: (k, t) => `Para el ${t}, pulse ${String(k)}.`,
    noTimes: 'Ahora no veo ninguna hora libre. El equipo buscará una con usted.',
    booked: (t) => `Queda reservado para el ${t}. Recibirá un correo electrónico.`,
    noted: (t) => `He anotado el ${t}. Aún no está reservado. El equipo se lo confirmará.`,
    bye: 'Gracias por llamar. Adiós.',
    wantsTime: /\b(?:reservar|agendar|(?:pedir|quiero|quisiera|necesito|querría) (?:una )?cita)\b/i,
    wantsPerson: /\b(?:hablar con (?:una persona|alguien)|operador\w*|que me llamen)\b/i,
    wrongNumber: /número equivocado|me he equivocado/i,
  },
  fr: {
    voice: 'fr-FR',
    hello: (b) =>
      `Bonjour. Vous parlez avec l’assistant à intelligence artificielle de ${b}, pas avec une personne. Ce que vous dites est noté pour l’équipe. Comment puis-je vous aider ? Pour parler à une personne, appuyez sur 0.`,
    more: 'Autre chose ?',
    wait: 'Un instant, s’il vous plaît.',
    again:
      'Pardon, je n’ai pas compris. Répétez, s’il vous plaît, ou appuyez sur 0 pour parler à une personne.',
    unknown:
      'Je n’ai pas la réponse. Appuyez sur 0 pour l’équipe, ou posez-moi une autre question.',
    person: 'Je vous passe l’équipe.',
    message: 'L’équipe va s’en occuper.',
    times: 'Ces horaires sont libres.',
    key: (k, t) => `Pour le ${t}, appuyez sur ${String(k)}.`,
    noTimes: 'Je ne vois pas d’horaire libre pour le moment. L’équipe en trouvera un avec vous.',
    booked: (t) => `C’est réservé pour le ${t}. Vous recevrez un e-mail.`,
    noted: (t) => `J’ai noté le ${t}. Ce n’est pas encore réservé. L’équipe vous le confirmera.`,
    bye: 'Merci de votre appel. Au revoir.',
    wantsTime: /\b(?:réserver|(?:prendre|voudrais|veux|fixer) (?:un )?rendez-vous)/i,
    wantsPerson: /\b(?:parler (?:à|avec) (?:une personne|quelqu.un)|standard|rappelez-moi)/i,
    wrongNumber: /mauvais numéro|trompé de numéro/i,
  },
  de: {
    voice: 'de-DE',
    hello: (b) =>
      `Guten Tag. Sie sprechen mit dem K.I.-Assistenten von ${b}, nicht mit einem Menschen. Was Sie sagen, wird für das Team aufgeschrieben. Wie kann ich helfen? Für einen Menschen drücken Sie die 0.`,
    more: 'Kann ich noch etwas für Sie tun?',
    wait: 'Einen Moment, bitte.',
    again:
      'Das habe ich leider nicht verstanden. Bitte sagen Sie es noch einmal, oder drücken Sie die 0 für einen Menschen.',
    unknown:
      'Darauf habe ich keine Antwort. Drücken Sie die 0 für das Team, oder fragen Sie mich etwas anderes.',
    person: 'Ich gebe Sie an das Team weiter.',
    message: 'Das Team kümmert sich darum.',
    times: 'Diese Zeiten sind frei.',
    key: (k, t) => `Für ${t} drücken Sie die ${String(k)}.`,
    noTimes: 'Ich sehe gerade keine freie Zeit. Das Team findet eine mit Ihnen.',
    booked: (t) => `Das ist gebucht für ${t}. Sie bekommen eine E-Mail dazu.`,
    noted: (t) =>
      `Ich habe ${t} aufgeschrieben. Es ist noch nicht gebucht. Das Team bestätigt es Ihnen.`,
    bye: 'Danke für Ihren Anruf. Auf Wiederhören.',
    wantsTime:
      /\b(?:buchen|reservieren|termin (?:vereinbaren|machen|ausmachen)|(?:einen|brauche|möchte|hätte gern\w*) termin)\b/i,
    wantsPerson:
      /\b(?:mit (?:einem menschen|jemandem|einer person) sprechen|mitarbeiter\w*|ruf\w* (?:sie )?mich zurück)\b/i,
    wrongNumber: /falsch verbunden|falsche nummer|verwählt/i,
  },
  it: {
    voice: 'it-IT',
    hello: (b) =>
      `Buongiorno. Parla con l’assistente di intelligenza artificiale di ${b}, non con una persona. Quello che dice viene scritto per il team. Come posso aiutarla? Per una persona, prema 0.`,
    more: 'Posso aiutarla in altro?',
    wait: 'Un momento, per favore.',
    again: 'Mi scusi, non ho capito. Lo ripeta, per favore, o prema 0 per una persona.',
    unknown: 'Non ho la risposta. Prema 0 per il team, o mi chieda un’altra cosa.',
    person: 'La passo al team.',
    message: 'Il team se ne occuperà.',
    times: 'Questi orari sono liberi.',
    key: (k, t) => `Per ${t}, prema ${String(k)}.`,
    noTimes: 'Ora non vedo orari liberi. Il team ne troverà uno con lei.',
    booked: (t) => `È prenotato per ${t}. Riceverà un’email.`,
    noted: (t) => `Ho annotato ${t}. Non è ancora prenotato. Il team le darà conferma.`,
    bye: 'Grazie per aver chiamato. Arrivederci.',
    wantsTime: /\b(?:prenotare|(?:fissare|vorrei|prendere) (?:un )?appuntamento)\b/i,
    wantsPerson: /\b(?:parlare con (?:una persona|qualcuno)|operatore|richiamatemi)\b/i,
    wrongNumber: /numero sbagliato|sbagliato numero/i,
  },
  pt: {
    voice: 'pt-PT',
    hello: (b) =>
      `Olá. Está a falar com o assistente de inteligência artificial de ${b}, não com uma pessoa. O que disser é anotado para a equipa. Como posso ajudar? Para uma pessoa, prima 0.`,
    more: 'Mais alguma coisa?',
    wait: 'Um momento, por favor.',
    again: 'Desculpe, não percebi. Repita, por favor, ou prima 0 para uma pessoa.',
    unknown: 'Não tenho a resposta. Prima 0 para a equipa, ou pergunte outra coisa.',
    person: 'Vou passar à equipa.',
    message: 'A equipa vai tratar disto.',
    times: 'Estes horários estão livres.',
    key: (k, t) => `Para ${t}, prima ${String(k)}.`,
    noTimes: 'Não vejo agora um horário livre. A equipa vai encontrar um consigo.',
    booked: (t) => `Está marcado para ${t}. Vai receber um e-mail.`,
    noted: (t) => `Anotei ${t}. Ainda não está marcado. A equipa vai confirmar.`,
    bye: 'Obrigado por ligar. Adeus.',
    wantsTime: /\b(?:agendar|reservar|marcar (?:uma )?(?:consulta|visita|hora|reunião)|marcação)/i,
    wantsPerson: /\b(?:falar com (?:uma pessoa|alguém)|operador\w*|liguem-me)/i,
    wrongNumber: /número errado|foi engano/i,
  },
  nl: {
    voice: 'nl-NL',
    hello: (b) =>
      `Hallo. U spreekt met de A.I.-assistent van ${b}, niet met een mens. Wat u zegt, wordt opgeschreven voor het team. Waarmee kan ik helpen? Voor een mens, toets 0.`,
    more: 'Kan ik nog iets voor u doen?',
    wait: 'Een ogenblik, alstublieft.',
    again: 'Sorry, dat heb ik niet begrepen. Zeg het nog eens, of toets 0 voor een mens.',
    unknown: 'Daar heb ik geen antwoord op. Toets 0 voor het team, of vraag mij iets anders.',
    person: 'Ik geef u door aan het team.',
    message: 'Het team kijkt hiernaar.',
    times: 'Deze tijden zijn vrij.',
    key: (k, t) => `Voor ${t}, toets ${String(k)}.`,
    noTimes: 'Ik zie nu geen vrije tijd. Het team zoekt er samen met u een.',
    booked: (t) => `Dat is geboekt voor ${t}. U krijgt er een e-mail over.`,
    noted: (t) => `Ik heb ${t} opgeschreven. Het is nog niet geboekt. Het team bevestigt het.`,
    bye: 'Bedankt voor het bellen. Tot ziens.',
    wantsTime: /\b(?:boeken|reserveren|afspraak (?:maken|plannen)|(?:een|wil|graag) afspraak)\b/i,
    wantsPerson: /\b(?:(?:mens|iemand|medewerker) spreken|medewerker|bel (?:me|mij) terug)\b/i,
    wrongNumber: /verkeerd (?:nummer|verbonden)/i,
  },
};

/** The languages the AI can take calls in. */
export const CALL_LANGUAGES = Object.keys(WORDS) as Language[];

const REGIONS: Record<string, string> = {
  'en GB': 'en-GB',
  'en IE': 'en-GB',
  'en AU': 'en-AU',
  'en NZ': 'en-AU',
  'en IN': 'en-IN',
  'es US': 'es-US',
  'es MX': 'es-MX',
  'fr CA': 'fr-CA',
  'pt BR': 'pt-BR',
};

/** Null for a language the AI can't take calls in. */
export function callWords(language: Language, country: string | null): CallWords | null {
  const words = WORDS[language];
  return words === undefined
    ? null
    : { ...words, voice: REGIONS[`${language} ${country ?? ''}`] ?? words.voice };
}
