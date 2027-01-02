/**
 * The guide inside SAM: how each main screen works, in plain words. It ships with the app, so
 * it is there without the internet. `also` names the screens inside that one.
 */
export interface Guide {
  path: string;
  title: string;
  about: string;
  steps: string[];
  also?: { path: string; title: string; text: string }[];
}

export const GUIDES: Guide[] = [
  {
    path: 'home',
    title: 'Home',
    about: 'Your day on one page: what to do next, your tasks, and how the business is doing.',
    steps: [
      'Start with “What to do next”. SAM ranks what matters most today and says why.',
      'Press its button to go there, or pick “Not now” to see it again later or dismiss it.',
      'Tick a task under “To do” when it is done.',
      'Change the period at the top right to compare this month with last month or the year.',
    ],
  },
  {
    path: 'ask',
    title: 'Ask SAM',
    about: 'Ask a question or give a job in your own words. The AI runs on this computer.',
    steps: [
      'Type something like “Who has not paid?” or “Add a task to call Ann on Friday”.',
      'When SAM wants to change something it shows the change first. Nothing happens until you say yes.',
      'Look at where each claim comes from. “No source found” means SAM has no record of it, so check it yourself.',
      'Add price lists and policies under Help centre, so SAM can answer from them.',
    ],
  },
  {
    path: 'notifications',
    title: 'Notifications',
    about: 'What happened since you last looked: replies, new leads, payments and problems.',
    steps: ['Open one to go straight to the person, deal or ticket it is about.'],
  },
  {
    path: 'contacts',
    title: 'Contacts',
    about: 'Everyone you deal with, and everything that happened with them.',
    steps: [
      'Press “New contact” to add one person, or use Import for a spreadsheet.',
      'Open a person to see their emails, calls, deals, quotes and invoices in one timeline.',
      'Write a note after a call, so the whole team knows.',
      'When someone asks what you hold about them, or asks to be forgotten, use “Privacy” on their page.',
    ],
    also: [
      { path: 'companies', title: 'Companies', text: 'The businesses your people work for.' },
      {
        path: 'lists',
        title: 'Lists',
        text: 'Groups that fill themselves by a rule, such as “bought this year”, or that you pick by hand.',
      },
      {
        path: 'import',
        title: 'Import',
        text: 'Brings in people, companies or deals from a CSV file. You check the columns before anything is saved.',
      },
      {
        path: 'move-in',
        title: 'Move in',
        text: 'Brings everything over from HubSpot, Mailchimp or Salesforce, with its history. You see first what would happen, and can undo it.',
      },
      {
        path: 'duplicates',
        title: 'Duplicates',
        text: 'Finds the same person twice and joins the two, keeping both histories.',
      },
      {
        path: 'calls',
        title: 'Calls',
        text: 'Call people with your own iPhone for free, see who still waits for a call back, and go through a list one by one. A Twilio number can add recording, a phone menu and an AI that answers callers from your help articles.',
      },
      {
        path: 'call-notes',
        title: 'Call notes',
        text: 'Record or type what was said in a call, a meeting or on a visit. This computer writes it down and suggests a summary, tasks and changes for you to approve.',
      },
      {
        path: 'map',
        title: 'Map of customers',
        text: 'Shows who is where and who is near someone, from a latitude and longitude. Nothing is sent out unless you turn on finding places from postcodes.',
      },
      {
        path: 'restore',
        title: 'Bring records back',
        text: 'Puts records back to how they were at a past date, for example before a bad import. You see every change first.',
      },
      {
        path: 'quality',
        title: 'Data quality',
        text: 'Shows records with something missing or out of date.',
      },
      {
        path: 'email-check',
        title: 'Email check',
        text: 'Finds addresses that look wrong before you write to them.',
      },
      {
        path: 'fields',
        title: 'Fields',
        text: 'Adds your own boxes to contacts, companies and deals.',
      },
      { path: 'scripts', title: 'Call scripts', text: 'What to say and do, step by step.' },
      { path: 'health', title: 'Health', text: 'Which customers are happy and which may leave.' },
    ],
  },
  {
    path: 'emails',
    title: 'Marketing',
    about: 'Emails to many people at once, and everything on your website.',
    steps: [
      'Connect your mailbox in Settings first.',
      'Make an email, send a test to yourself, then choose the list that gets it.',
      'SAM leaves out anyone who unsubscribed and adds the unsubscribe link for you.',
      'Look at the results: who opened it, who clicked, and who bought.',
    ],
    also: [
      {
        path: 'forms',
        title: 'Forms',
        text: 'Forms for your website. Each entry becomes a contact.',
      },
      {
        path: 'texts',
        title: 'Texts',
        text: 'Texts and WhatsApp messages to a list of people who agreed to them.',
      },
      { path: 'pages', title: 'Pages', text: 'Simple web pages for an offer, with a form.' },
      { path: 'gatherings', title: 'Events', text: 'Invite people and track who is coming.' },
      { path: 'surveys', title: 'Surveys', text: 'Ask customers how you did.' },
      { path: 'reviews', title: 'Reviews', text: 'Ask happy customers for a public review.' },
      { path: 'website', title: 'Website', text: 'See which pages people visit.' },
      { path: 'calendar', title: 'Calendar', text: 'Everything planned to go out, by day.' },
      {
        path: 'campaigns',
        title: 'Campaigns',
        text: 'Emails, pages and costs that belong together.',
      },
      {
        path: 'found',
        title: 'Being found',
        text: 'Check your website for search and AI answers.',
      },
      { path: 'links', title: 'Tracking links', text: 'Short links that count their clicks.' },
    ],
  },
  {
    path: 'deals',
    title: 'Deals',
    about: 'Every sale you are working on, from first talk to won or lost.',
    steps: [
      'Press “New deal” and give it a name, a value and a person.',
      'Drag it to the next stage as it moves on.',
      'Give each deal a next step with a date, so none goes quiet.',
      'Mark it won or lost. A reason for lost deals shows what to change.',
    ],
    also: [{ path: 'renewals', title: 'Renewals', text: 'Deals that come round again, and when.' }],
  },
  {
    path: 'tasks',
    title: 'Tasks',
    about: 'What you and your team have promised to do.',
    steps: [
      'Add a task with a date and, if it helps, the person or deal it is about.',
      'Give it to someone on the team, or keep it.',
      'Tick it when it is done.',
    ],
  },
  {
    path: 'promises',
    title: 'Promises',
    about: 'What you said you would do, and what customers said they would do.',
    steps: [
      'SAM finds promises in emails, texts and chats by itself.',
      'Press Yes to make a task with that day, or No promise.',
      'When a customer is late, press Write a friendly note, read it and send it.',
    ],
  },
  {
    path: 'our-ways',
    title: 'How we do things here',
    about: 'The steps of work you do often, for everybody and for new people.',
    steps: [
      'SAM shows what you did three times or more. Press Draft the steps.',
      'Correct them and save.',
      'Press Make a task of it to have the steps to tick off.',
    ],
  },
  {
    path: 'projects',
    title: 'Projects',
    about: 'Work with several steps for one customer, such as a job you won.',
    steps: [
      'Start one from a won deal, or from a template for work you do often.',
      'Add the tasks and log time as you go.',
      'Bill the time from the Time screen under Support.',
    ],
  },
  {
    path: 'tickets',
    title: 'Support',
    about: 'Questions and problems from customers, so none is forgotten.',
    steps: [
      'Emails and chats can become tickets by themselves. You can also add one by hand.',
      'Answer from the ticket: the customer gets an email. “Internal note” stays with the team.',
      'The clock shows how long is left to answer in time.',
      'Close it when it is solved.',
    ],
    also: [
      {
        path: 'inbox',
        title: 'Team inbox',
        text: 'Email with your customers in one place: who answers, what is new and what is done.',
      },
      {
        path: 'waiting',
        title: 'Who still waits',
        text: 'Everybody without an answer, from every channel, the longest wait first.',
      },
      { path: 'chats', title: 'Chat', text: 'Talk to people on your website.' },
      {
        path: 'help',
        title: 'Help centre',
        text: 'Articles for customers, and the files the AI answers from: text, CSV, PDF, Word and Excel.',
      },
      {
        path: 'ai-answers',
        title: 'AI answers',
        text: 'What the AI may answer by itself, and what it said.',
      },
      { path: 'bookings', title: 'Bookings', text: 'Pages where people pick a time with you.' },
      {
        path: 'team-week',
        title: 'Week',
        text: 'What everybody does this week. Drag something to another day or person.',
      },
      { path: 'shifts', title: 'Shifts', text: 'Who works when. Bookings follow it.' },
      { path: 'clock', title: 'Clock', text: 'Clock in and out, and the hours for payroll.' },
      {
        path: 'targets',
        title: 'Targets',
        text: 'How fast you want to answer, and your opening hours.',
      },
      {
        path: 'ticket-templates',
        title: 'Ticket templates',
        text: 'Ready-made tickets for work that repeats.',
      },
      { path: 'snippets', title: 'Snippets', text: 'Texts you use often, ready to insert.' },
      {
        path: 'equipment',
        title: 'Equipment',
        text: 'What customers have from you, and its warranty.',
      },
      { path: 'time', title: 'Time', text: 'Hours worked, ready to put on an invoice.' },
      { path: 'contracts', title: 'Contracts', text: 'Service agreements and when they end.' },
      { path: 'changes', title: 'Changes', text: 'Planned changes that need a yes first.' },
      { path: 'status', title: 'Status page', text: 'Tells customers when something is down.' },
    ],
  },
  {
    path: 'money',
    title: 'Money',
    about: 'Invoices, quotes and what people owe you.',
    steps: [
      'Make a quote, send it, and turn it into an invoice when the customer says yes.',
      'Send the invoice. SAM shows it as late when the due date passes.',
      'Record each payment, or connect Stripe in Settings to take cards.',
      'An invoice you sent can’t be changed. Cancel it or make a credit note instead.',
    ],
    also: [
      {
        path: 'quotes',
        title: 'Quotes',
        text: 'Offers with a price. Customers can accept them online.',
      },
      {
        path: 'sales-orders',
        title: 'Sales orders',
        text: 'What was ordered, delivered and billed.',
      },
      {
        path: 'repeat',
        title: 'Repeat',
        text: 'Invoices that send themselves every month or year.',
      },
      { path: 'products', title: 'Products', text: 'What you sell and for how much.' },
      { path: 'stock', title: 'Stock', text: 'How many you have, and when to order more.' },
      { path: 'suppliers', title: 'Suppliers', text: 'Who you buy from.' },
      { path: 'bills', title: 'Bills to pay', text: 'What you owe, and when it is due.' },
      {
        path: 'firms-with-sam',
        title: 'Firms with SAM',
        text: 'Orders, deliveries and invoices go straight to another firm that uses SAM, once you both agree.',
      },
      {
        path: 'payment-shield',
        title: 'Payment shield',
        text: 'New bank accounts on bills that somebody must check by phone, and emails that pretend to come from people you know.',
      },
      {
        path: 'for-a-buyer',
        title: 'For a buyer',
        text: 'What somebody asks before they buy a business: income, customers without names, contracts and what is missing.',
      },
      {
        path: 'prepaid',
        title: 'Packs and memberships',
        text: 'Visits paid ahead: sell them, and see what is left.',
      },
      {
        path: 'gift-cards',
        title: 'Gift cards',
        text: 'Sell them, and see what is still on them.',
      },
      {
        path: 'cash-flow',
        title: 'Cash flow',
        text: 'Money in the bank over the next 13 weeks, and the lowest point.',
      },
      {
        path: 'job-profit',
        title: 'Job profit',
        text: 'What each visit, project or deal earned after hours, parts and expenses.',
      },
      {
        path: 'quote-report',
        title: 'Quote report',
        text: 'Quotes sent, opened, won and lost, and which still wait.',
      },
      {
        path: 'purchase-orders',
        title: 'Purchase orders',
        text: 'What you ordered from suppliers.',
      },
      { path: 'expenses', title: 'Expenses', text: 'What you spent, and what to bill on.' },
      {
        path: 'contracts-to-sign',
        title: 'Contracts to sign',
        text: 'Contracts you write from templates and send to be signed online, with a certificate.',
      },
      {
        path: 'commission',
        title: 'Commission',
        text: 'What each person earns on won deals or paid invoices, by your own rules.',
      },
      {
        path: 'rewards',
        title: 'Rewards',
        text: 'Points for customers who buy, and rewards for people who bring you customers.',
      },
      {
        path: 'shops',
        title: 'Online shops',
        text: 'Orders, customers and products from Shopify, WooCommerce and Etsy, and an email about baskets left behind.',
      },
      {
        path: 'money-reports',
        title: 'Tax and profit',
        text: 'Tax you charged, and what each product earns.',
      },
    ],
  },
  {
    path: 'reports',
    title: 'Reports',
    about: 'Answers in numbers: sales, support, marketing and the team.',
    steps: [
      'Pick what to count and how to split it, then save the report.',
      'Put the reports you look at most together on a dashboard.',
      'Have one emailed to you every week or month.',
      'Use “How a detail changed over time” to see, month by month, how many had each value.',
    ],
  },
  {
    path: 'automations',
    title: 'Automations',
    about: 'Jobs SAM does by itself, such as a welcome email or a reminder.',
    steps: [
      'Start from a ready-made one, or describe what you want to the AI.',
      'Read the steps on the canvas and change the texts.',
      'Try it on one person before you turn it on. A practice copy (in Settings) is the safest place.',
      'Look at its runs to see what it did and for whom.',
    ],
    also: [
      { path: 'tables', title: 'Tables', text: 'Lists an automation can look things up in.' },
      {
        path: 'shared',
        title: 'Shared values',
        text: 'Texts and numbers several automations use.',
      },
      {
        path: 'pdf-layouts',
        title: 'PDF layouts',
        text: 'Your own letters, filled in for a customer by the step “Make a PDF”.',
      },
    ],
  },
  {
    path: 'approvals',
    title: 'Approvals',
    about: 'What the AI or an automation wants to do and may not do without you.',
    steps: [
      'Read the change. Under it you see where each claim comes from.',
      '“No source found” means nothing in SAM backs it up. Check it before you say yes.',
      'Approve it, or decline and nothing happens.',
    ],
  },
  {
    path: 'records',
    title: 'Records',
    about: 'Anything else your business keeps track of, such as cars, rooms or courses.',
    steps: [
      'Give the new kind a name and its fields.',
      'Then add records and link them to people.',
      'Add a link field to connect two kinds, such as a visit and the pet it was for.',
    ],
  },
  {
    path: 'team',
    title: 'Team',
    about: 'Who may use SAM, and what each person may see and do.',
    steps: [
      'Add a person and pick a role. Give each only what they need.',
      'Turn on two-step sign-in for everyone to keep strangers out.',
      'When someone leaves, turn off their sign-in. Their work stays.',
    ],
    also: [
      {
        path: 'signin',
        title: 'Your sign-in',
        text: 'Your own password, two-step sign-in and time zone.',
      },
    ],
  },
  {
    path: 'settings',
    title: 'Settings',
    about: 'Your business details, the services you connect, and your backups.',
    steps: [
      'Fill in your business name and address: they go on invoices and emails.',
      'Connect your mailbox, and Twilio or Stripe if you use them. Your accounts, your prices.',
      'Set up a safe copy on another drive under “Copies and old data”.',
    ],
    also: [
      {
        path: 'connect',
        title: 'All connections',
        text: 'Every app SAM can work with, what you need for it, and whether it is on.',
      },
      {
        path: 'packs',
        title: 'Starter packs',
        text: 'Fields, stages, emails and automations for your kind of business. Look first, then add.',
      },
      {
        path: 'browser-add-on',
        title: 'Browser add-on',
        text: 'Saves a person from an email or a website to SAM with one click.',
      },
      {
        path: 'what-left',
        title: 'What left this Mac',
        text: 'Every connection SAM made, by day: to whom, why and how much. One switch lets nothing leave for AI, and “Prove it” runs the AI with the Wi-Fi off.',
      },
      {
        path: 'clients-see',
        title: 'What clients see',
        text: 'A page for clients on how you use AI, and “What we know about you” in their portal.',
      },
      {
        path: 'night',
        title: 'Night work',
        text: 'What SAM reads and prepares while nobody works, and what it found.',
      },
      {
        path: 'rehearsal',
        title: 'Rehearsal',
        text: 'The AI answers questions you already answered, next to your own answers. Nothing is sent.',
      },
      {
        path: 'ai-lessons',
        title: 'What the AI learned',
        text: 'The corrections your team makes, turned into rules you say yes to, and the questions the AI was not sure about.',
      },
      {
        path: 'ai-receipts',
        title: 'AI receipts',
        text: 'Everything the AI did and who agreed, in a log that can’t be changed, with a report for a customer who complains.',
      },
      {
        path: 'sealed',
        title: 'Sealed clients',
        text: 'Clients no AI and no outside app may read, and whom only the people you choose can find.',
      },
      {
        path: 'places',
        title: 'Your places',
        text: 'For a business with more than one address: who works where, and how each place does.',
      },
      {
        path: 'copies',
        title: 'Copies and old data',
        text: 'A second, checked copy of everything in another place, rules for deleting old data, and a practice copy to try things in.',
      },
      {
        path: 'updates',
        title: 'Updates',
        text: 'Which SAM you have, what is new in it, and installing a newer one. SAM makes a backup first and asks before it installs.',
      },
      { path: 'pipelines', title: 'Pipelines', text: 'The stages a sale goes through.' },
      { path: 'scoring', title: 'Lead scoring', text: 'What makes someone a hot lead.' },
      { path: 'ai', title: 'AI control', text: 'What the AI may do, and one button to stop it.' },
      { path: 'ai-chat', title: 'AI chat', text: 'What the AI remembers and how it writes.' },
      { path: 'keys', title: 'API keys', text: 'Lets your website or another app talk to SAM.' },
      {
        path: 'logs',
        title: 'Send logs',
        text: 'Sends SAM’s own log to the tool your IT team watches its programs with.',
      },
      {
        path: 'api-guide',
        title: 'Use SAM from other programs',
        text: 'Examples for programs that read or change SAM with a key.',
      },
      { path: 'hooks', title: 'Webhooks', text: 'Passes news between SAM and other apps.' },
      {
        path: 'other-programs',
        title: 'Zapier, Make and n8n',
        text: 'Joins SAM to other apps through these programs, step by step.',
      },
    ],
  },
  {
    path: 'activity',
    title: 'Activity',
    about: 'Who changed what, and when, including the AI and automations.',
    steps: ['Look here first when something is not as you left it.'],
  },
];

/** The guide for a screen: its own, or the one of the screen it belongs to. */
export const guideFor = (path: string): Guide | undefined =>
  GUIDES.find((g) => g.path === path || g.also?.some((a) => a.path === path) === true);

/** Guides holding every word asked for, best first (a word in a title counts most). */
export function searchGuides(asked: string): Guide[] {
  const words = asked.toLowerCase().split(/\s+/).filter(Boolean);
  const score = (g: Guide) => {
    const titles = [g.title, ...(g.also ?? []).map((a) => a.title)].join(' ').toLowerCase();
    const all = [titles, g.about, ...g.steps, ...(g.also ?? []).map((a) => a.text)]
      .join(' ')
      .toLowerCase();
    if (!words.every((w) => all.includes(w))) return 0;
    return 1 + words.filter((w) => titles.includes(w)).length;
  };
  return GUIDES.map((g) => ({ g, s: score(g) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.g);
}
