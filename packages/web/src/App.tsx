import { Branches } from './screens/Branches.js';
import { Bills, CashFlowPage, JobProfitPage, QuoteReportPage } from './screens/BusinessMoney.js';
import { Clock } from './screens/Clock.js';
import { Shifts, TeamWeekPage } from './screens/TeamWeek.js';
import { WhoWaits } from './screens/Waiting.js';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  Bell,
  CircleHelp,
  ChartNoAxesColumn,
  Database,
  Handshake,
  FolderKanban,
  History,
  House,
  LifeBuoy,
  LogOut,
  Megaphone,
  Moon,
  Settings as SettingsIcon,
  ShieldCheck,
  Sparkles,
  SquareCheckBig,
  Sun,
  Users,
  UsersRound,
  Wallet,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { HelperBubble } from './assistant.js';
import { JumpTo } from './jump.js';
import { ShowIn } from './currency.js';
import { Logo } from './logo.js';
import { Axolotl } from './axolotl.js';
import { ApiError, call, setZone, type User } from './api.js';
import { ErrorNote, Field, useAction, useLoad } from './ui.js';
import { Home } from './screens/Home.js';
import { AiChat } from './screens/AiChat.js';
import { Ask } from './screens/Ask.js';
import { Contacts, ContactPage } from './screens/Contacts.js';
import {
  Companies,
  CompanyPage,
  Duplicates,
  Fields,
  Import,
  ListPage,
  Lists,
} from './screens/ContactTools.js';
import { AddressCheckPage } from './screens/EmailExtras.js';
import { DealPage, Deals } from './screens/Deals.js';
import { Accounting } from './screens/Accounting.js';
import { BankFiles } from './screens/BankFiles.js';
import { Withdrawals } from './screens/Withdrawals.js';
import { WaysToPay } from './screens/WaysToPay.js';
import { MoneyReports, Renewals } from './screens/MoneyExtras.js';
import {
  ArticlePage,
  BookingPageView,
  Bookings,
  ChatPage,
  Chats,
  HelpCentre,
  Targets,
} from './screens/Service.js';
import { MailPage, TeamInbox } from './screens/TeamInbox.js';
import { AiAnswers } from './screens/Answers.js';
import {
  CampaignPage,
  Campaigns,
  EmailPage,
  Emails,
  FormPage,
  Forms,
  LandingPageView,
  LandingPages,
  Surveys,
  TrackingLinks,
} from './screens/Marketing.js';
import { NewBusiness } from './screens/NewBusiness.js';
import { Reviews, WebsiteVisits } from './screens/Website.js';
import { Playbooks } from './screens/Playbooks.js';
import { Snippets } from './screens/Snippets.js';
import { ChangePage, Changes } from './screens/Changes.js';
import { Contracts } from './screens/Contracts.js';
import { Equipment, EquipmentPage } from './screens/Equipment.js';
import { Expenses } from './screens/Expenses.js';
import { Health } from './screens/Health.js';
import { StatusPage } from './screens/StatusPage.js';
import { TextCampaignPage, TextCampaigns } from './screens/Texts.js';
import { GiftCards, PrepaidPage } from './screens/Prepaid.js';
import { Rewards } from './screens/Rewards.js';
import { Shops } from './screens/Shops.js';
import { AllConnections } from './screens/AllConnections.js';
import { BrowserAddon } from './screens/BrowserAddon.js';
import { MoveIn } from './screens/MoveIn.js';
import { OwnAccounts } from './screens/OwnAccounts.js';
import { OwnSignInButtons } from './screens/OwnSignIn.js';
import { StarterPacks } from './screens/StarterPacks.js';
import { PurchaseOrderPage, PurchaseOrders, Stock, Suppliers } from './screens/Stock.js';
import { ProjectPage, Projects } from './screens/Projects.js';
import { Tasks } from './screens/Tasks.js';
import { TicketTemplates } from './screens/TicketTemplates.js';
import { Tickets, TicketPage } from './screens/Tickets.js';
import { TicketKinds } from './screens/TicketKinds.js';
import { VisitPage, Visits } from './screens/Visits.js';
import { Time } from './screens/Time.js';
import {
  InvoicePage,
  Money,
  Products,
  QuotePage,
  Quotes,
  RepeatInvoices,
} from './screens/Money.js';
import { SalesOrderPage, SalesOrders } from './screens/SalesOrders.js';
import { Reports } from './screens/Reports.js';
import { AgentPage, Agents } from './screens/Agents.js';
import { AiRules, AiSkills, ConnectedApps } from './screens/AgentTools.js';
import { Automations, AutomationEditor } from './screens/Automations.js';
import { PdfLayouts } from './screens/PdfLayouts.js';
import { LookupTablePage, LookupTables, SharedValues } from './screens/AutomationData.js';
import { AiReach } from './screens/AiReach.js';
import { PicturesPage } from './screens/Pictures.js';
import { AiControl, AiStoppedNote } from './screens/AiControl.js';
import { DataQuality } from './screens/DataQuality.js';
import { Calls } from './screens/Calls.js';
import { CallNotePage, CallNotes } from './screens/CallNotes.js';
import { Approvals } from './screens/Approvals.js';
import { AiVisitors } from './screens/AiVisitors.js';
import { Ads } from './screens/Ads.js';
import { IncomeReport } from './screens/IncomeReport.js';
import { FindOnline } from './screens/FindOnline.js';
import { GatheringPage, Gatherings } from './screens/Gatherings.js';
import { OwnSurveyPage } from './screens/OwnSurveys.js';
import { Records } from './screens/Records.js';
import { CustomerMap } from './screens/CustomerMap.js';
import { Restore } from './screens/Restore.js';
import { Commission } from './screens/Commission.js';
import { WrittenContractPage, WrittenContracts } from './screens/WrittenContracts.js';
import { PasskeySignIn } from './screens/Safety.js';
import { Team, YourSignIn } from './screens/Team.js';
import { ApiKeys, Pipelines, Scoring, Webhooks } from './screens/Admin.js';
import { OtherPrograms } from './screens/OtherPrograms.js';
import { Outside } from './screens/Outside.js';
import { Settings } from './screens/Settings.js';
import { NightWork, OurWays, Promises } from './screens/Night.js';
import { ForABuyer, WhatClientsSee } from './screens/YourData.js';
import { Rehearsal } from './screens/Rehearsal.js';
import { AiLessons } from './screens/AiLessons.js';
import { AiReceipts } from './screens/AiReceipts.js';
import { Partners } from './screens/Partners.js';
import { PaymentShield } from './screens/PaymentShield.js';
import { SealedClients, WhatLeft } from './screens/Trust.js';
import { PracticeBanner, SafeCopies } from './screens/SafeCopies.js';
import { MoveNote, UpdateBanner, Updates } from './screens/Updates.js';
import { GuidePage } from './screens/Guide.js';
import { GetHelp, keepInMenu, type SimpleView } from './screens/Ease.js';
import { setSimplePages } from './simple.js';
import { Activity } from './screens/Activity.js';
import { ApiGuidePage } from './screens/ApiGuide.js';
import { rememberLanguage, savedLanguage } from './language.js';
import { StillEnglish } from './screens/Language.js';
import { LogSending } from './screens/LogSending.js';
import { MarketingCalendar } from './screens/Calendar.js';
import { SocialPage } from './screens/Social.js';
import { PostPage } from './screens/SocialPost.js';
import { Notifications, type NotificationList } from './screens/Notifications.js';

export interface Me {
  user: User;
  /** The time zone their screens use: their own, or the business's. */
  zone?: string;
  operations: string[];
  /** The business requires two-step sign-in and this person hasn't set it up yet. */
  twoStepSetupNeeded?: boolean;
}

/** The menu's sections, in order. Top-level screens name their section in ICONS. */
const SECTIONS = ['', 'Grow', 'Serve', 'Insight', 'Build', 'Admin'];

const ICONS: Record<string, [LucideIcon, string]> = {
  home: [House, ''],
  ask: [Sparkles, ''],
  notifications: [Bell, ''],
  contacts: [Users, 'Grow'],
  emails: [Megaphone, 'Grow'],
  deals: [Handshake, 'Grow'],
  tasks: [SquareCheckBig, 'Serve'],
  projects: [FolderKanban, 'Serve'],
  tickets: [LifeBuoy, 'Serve'],
  money: [Wallet, 'Insight'],
  reports: [ChartNoAxesColumn, 'Insight'],
  automations: [Workflow, 'Build'],
  approvals: [ShieldCheck, 'Build'],
  records: [Database, 'Build'],
  team: [UsersRound, 'Admin'],
  settings: [SettingsIcon, 'Admin'],
  activity: [History, 'Admin'],
};

/** Pages that are always one click away, so nobody has to keep them. */
const SHOWN_ALWAYS = new Set(['home', 'settings', 'guide', 'get-help', 'notifications', 'ask']);

type Theme = 'light' | 'dark' | 'system';

/** Light, dark or the computer's setting, remembered on this computer. */
function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem('sam-theme');
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  });
  useEffect(() => {
    if (theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }, [theme]);
  const toggle = () => {
    const dark =
      theme === 'dark' ||
      (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    const next = dark ? 'light' : 'dark';
    localStorage.setItem('sam-theme', next);
    setTheme(next);
  };
  return [theme, toggle];
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
}

/** Each screen, the operation it needs, and its place in the menu. */
const MENU: { path: string; label: string; needs: string; hidden?: boolean; group?: string }[] = [
  { path: 'home', label: 'Home', needs: 'overview' },
  { path: 'ask', label: 'Ask SAM', needs: 'ask' },
  { path: 'notifications', label: 'Notifications', needs: 'notifications' },
  { path: 'contacts', label: 'Contacts', needs: 'contacts' },
  { path: 'companies', label: 'Companies', needs: 'companies', hidden: true, group: 'contacts' },
  {
    path: 'new-business',
    label: 'Find new business',
    needs: 'findBusiness',
    hidden: true,
    group: 'contacts',
  },
  { path: 'lists', label: 'Lists', needs: 'segments', hidden: true, group: 'contacts' },
  { path: 'import', label: 'Import', needs: 'importContacts', hidden: true, group: 'contacts' },
  { path: 'move-in', label: 'Move in', needs: 'moves', hidden: true, group: 'contacts' },
  { path: 'duplicates', label: 'Duplicates', needs: 'duplicates', hidden: true, group: 'contacts' },
  {
    path: 'quality',
    label: 'Data quality',
    needs: 'dataQuality',
    hidden: true,
    group: 'contacts',
  },
  {
    path: 'email-check',
    label: 'Email check',
    needs: 'checkAddresses',
    hidden: true,
    group: 'contacts',
  },
  { path: 'fields', label: 'Fields', needs: 'defineCustomField', hidden: true, group: 'contacts' },
  { path: 'scripts', label: 'Call scripts', needs: 'playbooks', hidden: true, group: 'contacts' },
  { path: 'health', label: 'Health', needs: 'customersHealth', hidden: true, group: 'contacts' },
  { path: 'map', label: 'Map', needs: 'customerMap', hidden: true, group: 'contacts' },
  { path: 'calls', label: 'Calls', needs: 'missedCalls', hidden: true, group: 'contacts' },
  {
    path: 'call-notes',
    label: 'Call notes',
    needs: 'callNotes',
    hidden: true,
    group: 'contacts',
  },
  {
    path: 'restore',
    label: 'Bring records back',
    needs: 'restoreRecords',
    hidden: true,
    group: 'contacts',
  },
  { path: 'emails', label: 'Marketing', needs: 'templates' },
  { path: 'texts', label: 'Texts', needs: 'textCampaigns', hidden: true, group: 'emails' },
  { path: 'forms', label: 'Forms', needs: 'forms', hidden: true, group: 'emails' },
  { path: 'pages', label: 'Pages', needs: 'landingPages', hidden: true, group: 'emails' },
  { path: 'gatherings', label: 'Events', needs: 'gatherings', hidden: true, group: 'emails' },
  { path: 'surveys', label: 'Surveys', needs: 'surveyResults', hidden: true, group: 'emails' },
  { path: 'reviews', label: 'Reviews', needs: 'reviewRequests', hidden: true, group: 'emails' },
  { path: 'website', label: 'Website', needs: 'websiteTracking', hidden: true, group: 'emails' },
  {
    path: 'calendar',
    label: 'Calendar',
    needs: 'marketingCalendar',
    hidden: true,
    group: 'emails',
  },
  {
    path: 'campaigns',
    label: 'Campaigns',
    needs: 'campaigns',
    hidden: true,
    group: 'emails',
  },
  {
    path: 'social',
    label: 'Social and advertising',
    needs: 'socialAccounts',
    hidden: true,
    group: 'emails',
  },
  { path: 'posts', label: 'Calendar', needs: 'socialPostTools', hidden: true, group: 'emails' },
  { path: 'ads', label: 'Ads', needs: 'adPlans', hidden: true, group: 'emails' },
  { path: 'found', label: 'Being found', needs: 'siteChecks', hidden: true, group: 'emails' },
  { path: 'pictures', label: 'Pictures', needs: 'pictureIdea', hidden: true, group: 'emails' },
  {
    path: 'ai-visitors',
    label: 'AI visitors',
    needs: 'assistantAsks',
    hidden: true,
    group: 'emails',
  },
  {
    path: 'links',
    label: 'Tracking links',
    needs: 'trackingLinks',
    hidden: true,
    group: 'emails',
  },
  { path: 'deals', label: 'Deals', needs: 'deals' },
  { path: 'renewals', label: 'Renewals', needs: 'renewals', hidden: true, group: 'deals' },
  { path: 'tasks', label: 'Tasks', needs: 'tasks' },
  { path: 'promises', label: 'Promises', needs: 'promises', hidden: true, group: 'tasks' },
  {
    path: 'our-ways',
    label: 'How we do things here',
    needs: 'ourWays',
    hidden: true,
    group: 'tasks',
  },
  { path: 'projects', label: 'Projects', needs: 'projects' },
  { path: 'tickets', label: 'Support', needs: 'tickets' },
  { path: 'inbox', label: 'Team inbox', needs: 'inbox', hidden: true, group: 'tickets' },
  { path: 'chats', label: 'Chat', needs: 'chats', hidden: true, group: 'tickets' },
  { path: 'help', label: 'Help centre', needs: 'articles', hidden: true, group: 'tickets' },
  { path: 'ai-answers', label: 'AI answers', needs: 'aiAnswers', hidden: true, group: 'tickets' },
  { path: 'bookings', label: 'Bookings', needs: 'bookingPages', hidden: true, group: 'tickets' },
  { path: 'visits', label: 'Visits', needs: 'fieldJobs', hidden: true, group: 'tickets' },
  { path: 'waiting', label: 'Who still waits', needs: 'whoWaits', hidden: true, group: 'tickets' },
  { path: 'team-week', label: 'Week', needs: 'teamWeek', hidden: true, group: 'tickets' },
  { path: 'shifts', label: 'Shifts', needs: 'shifts', hidden: true, group: 'tickets' },
  { path: 'clock', label: 'Clock in and out', needs: 'myClock', hidden: true, group: 'tickets' },
  { path: 'targets', label: 'Targets', needs: 'servicePolicy', hidden: true, group: 'tickets' },
  {
    path: 'ticket-kinds',
    label: 'Kinds of ticket',
    needs: 'ticketTypes',
    hidden: true,
    group: 'tickets',
  },
  {
    path: 'ticket-templates',
    label: 'Ticket templates',
    needs: 'ticketTemplates',
    hidden: true,
    group: 'tickets',
  },
  { path: 'snippets', label: 'Snippets', needs: 'snippets', hidden: true, group: 'tickets' },
  { path: 'equipment', label: 'Equipment', needs: 'assets', hidden: true, group: 'tickets' },
  { path: 'time', label: 'Time', needs: 'timesheet', hidden: true, group: 'tickets' },
  { path: 'contracts', label: 'Contracts', needs: 'contracts', hidden: true, group: 'tickets' },
  { path: 'changes', label: 'Changes', needs: 'changeRequests', hidden: true, group: 'tickets' },
  { path: 'status', label: 'Status page', needs: 'statusPage', hidden: true, group: 'tickets' },
  { path: 'money', label: 'Money', needs: 'invoices' },
  {
    path: 'income',
    label: 'Income over time',
    needs: 'incomeReport',
    hidden: true,
    group: 'money',
  },
  { path: 'quotes', label: 'Quotes', needs: 'quotes', hidden: true, group: 'money' },
  {
    path: 'contracts-to-sign',
    label: 'Contracts to sign',
    needs: 'writtenContracts',
    hidden: true,
    group: 'money',
  },
  { path: 'commission', label: 'Commission', needs: 'commission', hidden: true, group: 'money' },
  { path: 'rewards', label: 'Rewards', needs: 'loyalty', hidden: true, group: 'money' },
  { path: 'shops', label: 'Online shops', needs: 'shops', hidden: true, group: 'money' },
  {
    path: 'sales-orders',
    label: 'Sales orders',
    needs: 'salesOrders',
    hidden: true,
    group: 'money',
  },
  { path: 'repeat', label: 'Repeat', needs: 'recurringInvoices', hidden: true, group: 'money' },
  { path: 'products', label: 'Products', needs: 'products', hidden: true, group: 'money' },
  { path: 'stock', label: 'Stock', needs: 'stock', hidden: true, group: 'money' },
  { path: 'suppliers', label: 'Suppliers', needs: 'suppliers', hidden: true, group: 'money' },
  {
    path: 'purchase-orders',
    label: 'Purchase orders',
    needs: 'purchaseOrders',
    hidden: true,
    group: 'money',
  },
  { path: 'bills', label: 'Bills to pay', needs: 'bills', hidden: true, group: 'money' },
  {
    path: 'firms-with-sam',
    label: 'Firms with SAM',
    needs: 'partnerWork',
    hidden: true,
    group: 'money',
  },
  {
    path: 'payment-shield',
    label: 'Payment shield',
    needs: 'paymentChecks',
    hidden: true,
    group: 'money',
  },
  {
    path: 'for-a-buyer',
    label: 'For a buyer',
    needs: 'shareHandover',
    hidden: true,
    group: 'money',
  },
  {
    path: 'clients-see',
    label: 'What clients see',
    needs: 'portalAbout',
    hidden: true,
    group: 'settings',
  },
  { path: 'night', label: 'Night work', needs: 'nightWork', hidden: true, group: 'settings' },
  {
    path: 'rehearsal',
    label: 'Rehearsal',
    needs: 'startRehearsal',
    hidden: true,
    group: 'settings',
  },
  {
    path: 'ai-lessons',
    label: 'What the AI learned',
    needs: 'aiLessons',
    hidden: true,
    group: 'settings',
  },
  {
    path: 'ai-receipts',
    label: 'AI receipts',
    needs: 'aiReceipts',
    hidden: true,
    group: 'settings',
  },
  {
    path: 'prepaid',
    label: 'Packs and memberships',
    needs: 'prepaid',
    hidden: true,
    group: 'money',
  },
  { path: 'gift-cards', label: 'Gift cards', needs: 'giftCards', hidden: true, group: 'money' },
  { path: 'cash-flow', label: 'Cash flow', needs: 'cashFlow', hidden: true, group: 'money' },
  { path: 'job-profit', label: 'Job profit', needs: 'jobProfits', hidden: true, group: 'money' },
  {
    path: 'quote-report',
    label: 'Quote report',
    needs: 'quoteReport',
    hidden: true,
    group: 'money',
  },
  { path: 'expenses', label: 'Expenses', needs: 'expenses', hidden: true, group: 'money' },
  {
    path: 'bank-payments',
    label: 'Bank payments',
    needs: 'bankFiles',
    hidden: true,
    group: 'money',
  },
  {
    path: 'accounting',
    label: 'Accounting files',
    needs: 'accounting',
    hidden: true,
    group: 'money',
  },
  { path: 'withdrawals', label: 'Withdrawals', needs: 'withdrawals', hidden: true, group: 'money' },
  { path: 'ways-to-pay', label: 'Ways to pay', needs: 'payDetails', hidden: true, group: 'money' },
  {
    path: 'money-reports',
    label: 'Tax and profit',
    needs: 'taxReport',
    hidden: true,
    group: 'money',
  },
  { path: 'reports', label: 'Reports', needs: 'report' },
  { path: 'automations', label: 'Automations', needs: 'workflows' },
  {
    path: 'agents',
    label: 'AI agents',
    needs: 'aiAgents',
    hidden: true,
    group: 'automations',
  },
  {
    path: 'ai-skills',
    label: 'AI skills',
    needs: 'aiSkills',
    hidden: true,
    group: 'automations',
  },
  {
    path: 'ai-rules',
    label: 'What the AI may do',
    needs: 'aiToolRules',
    hidden: true,
    group: 'automations',
  },
  {
    path: 'ai-apps',
    label: 'Connected apps',
    needs: 'connectedApps',
    hidden: true,
    group: 'automations',
  },
  { path: 'tables', label: 'Tables', needs: 'lookupTables', hidden: true, group: 'automations' },
  {
    path: 'pdf-layouts',
    label: 'PDF layouts',
    needs: 'pdfLayouts',
    hidden: true,
    group: 'automations',
  },
  {
    path: 'shared',
    label: 'Shared values',
    needs: 'sharedValues',
    hidden: true,
    group: 'automations',
  },
  { path: 'approvals', label: 'Approvals', needs: 'pendingChanges' },
  { path: 'records', label: 'Records', needs: 'objects' },
  { path: 'team', label: 'Team', needs: 'users' },
  { path: 'signin', label: 'Your sign-in', needs: 'twoStepStatus', hidden: true },
  { path: 'settings', label: 'Settings', needs: 'settings' },
  {
    path: 'connect',
    label: 'All connections',
    needs: 'connectables',
    hidden: true,
    group: 'settings',
  },
  { path: 'packs', label: 'Starter packs', needs: 'starterPacks', hidden: true, group: 'settings' },
  {
    path: 'browser-add-on',
    label: 'Browser add-on',
    needs: 'addonKeys',
    hidden: true,
    group: 'settings',
  },
  {
    path: 'copies',
    label: 'Copies and old data',
    needs: 'awayBackup',
    hidden: true,
    group: 'settings',
  },
  {
    path: 'what-left',
    label: 'What left this Mac',
    needs: 'whatLeft',
    hidden: true,
    group: 'settings',
  },
  {
    path: 'sealed',
    label: 'Sealed clients',
    needs: 'sealedClients',
    hidden: true,
    group: 'settings',
  },
  { path: 'updates', label: 'Updates', needs: 'updates', hidden: true, group: 'settings' },
  {
    path: 'pipelines',
    label: 'Pipelines',
    needs: 'createPipeline',
    hidden: true,
    group: 'settings',
  },
  {
    path: 'scoring',
    label: 'Lead scoring',
    needs: 'createScoreRule',
    hidden: true,
    group: 'settings',
  },
  { path: 'ai', label: 'AI control', needs: 'aiStopped', hidden: true, group: 'settings' },
  { path: 'ai-chat', label: 'AI chat', needs: 'aiMemories', hidden: true, group: 'settings' },
  {
    path: 'ai-reach',
    label: 'Ask from anywhere',
    needs: 'aiReach',
    hidden: true,
    group: 'settings',
  },
  {
    path: 'outside',
    label: 'Phones and other computers',
    needs: 'outsideMine',
    hidden: true,
    group: 'settings',
  },
  { path: 'keys', label: 'API keys', needs: 'apiKeys', hidden: true, group: 'settings' },
  {
    path: 'api-guide',
    label: 'Use SAM from other programs',
    needs: 'apiGuide',
    hidden: true,
    group: 'settings',
  },
  { path: 'hooks', label: 'Webhooks', needs: 'inboundWebhooks', hidden: true, group: 'settings' },
  {
    path: 'other-programs',
    label: 'Zapier, Make and n8n',
    needs: 'inboundWebhooks',
    hidden: true,
    group: 'settings',
  },
  {
    path: 'google-microsoft',
    label: 'Google and Microsoft',
    needs: 'ownApps',
    hidden: true,
    group: 'settings',
  },
  { path: 'places', label: 'Your places', needs: 'branches', hidden: true, group: 'settings' },
  { path: 'logs', label: 'Send logs', needs: 'logTargets', hidden: true, group: 'settings' },
  { path: 'activity', label: 'Activity', needs: 'activity' },
  { path: 'guide', label: 'Guide', needs: 'overview', hidden: true },
  { path: 'get-help', label: 'Get help', needs: 'aboutThisSam', hidden: true },
];

function useHash(): string[] {
  const read = () => window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const [parts, setParts] = useState(read);
  useEffect(() => {
    const on = () => {
      setParts(read());
    };
    window.addEventListener('hashchange', on);
    return () => {
      window.removeEventListener('hashchange', on);
    };
  }, []);
  return parts;
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<'loading' | 'setup' | 'login' | 'in'>('loading');
  const parts = useHash();
  const [theme, toggleTheme] = useTheme();
  const [simple, setSimple] = useState<SimpleView | null>(null);
  // The simple view's "Show more": the whole menu, until SAM is opened again.
  const [allMenu, setAllMenu] = useState(false);
  const [helperOpen, setHelperOpen] = useState(false);
  // Bumped when "Show amounts in" changes, so the page reloads its amounts in the new currency.
  const [shown, setShown] = useState(0);
  const reshow = useCallback(() => {
    setShown((n) => n + 1);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const signedIn = await call<Me>('me');
      const language = signedIn.user.language ?? 'en';
      if (language !== savedLanguage()) {
        rememberLanguage(language);
        // Unless this browser keeps nothing: then it would load again for ever.
        if (savedLanguage() === language) {
          window.location.reload();
          return;
        }
      }
      setZone(signedIn.zone);
      const view = signedIn.operations.includes('simpleView')
        ? await call<SimpleView | null>('simpleView')
        : null;
      setSimplePages(view?.pages ?? null);
      setSimple(view);
      setMe(signedIn);
      setState('in');
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 401) throw e;
      const { needsSetup } = await call<{ needsSetup: boolean }>('needsSetup');
      setState(needsSetup ? 'setup' : 'login');
    }
  }, []);
  useEffect(() => {
    void refresh();
    const on = () => void refresh();
    window.addEventListener('sam:menu', on);
    return () => {
      window.removeEventListener('sam:menu', on);
    };
  }, [refresh]);
  // The count of new notifications in the menu, checked again on each move.
  const notes = useLoad<NotificationList>(
    state === 'in' &&
      me?.twoStepSetupNeeded !== true &&
      me?.operations.includes('notifications') === true
      ? 'notifications'
      : null,
    { limit: 1 },
    [parts.join('/')],
  );

  if (state === 'loading') return <p className="muted center">Opening SAM…</p>;
  if (state !== 'in' || me === null) {
    return (
      <>
        <PracticeBanner />
        <MoveNote />
        <SignIn setup={state === 'setup'} onDone={() => void refresh()} />
      </>
    );
  }

  const allowed = MENU.filter((m) => me.operations.includes(m.needs));
  // A screen this person may not use (e.g. after someone else signed out) shows Home.
  const [wanted = 'home', id] = parts;
  const mustSetUp = me.twoStepSetupNeeded === true;
  const screen = mustSetUp ? 'signin' : allowed.some((m) => m.path === wanted) ? wanted : 'home';
  const can = (op: string) => me.operations.includes(op);
  const group = MENU.find((m) => m.path === screen)?.group;
  let page: ReactNode;
  switch (screen) {
    case 'ask':
      page = <Ask can={can} />;
      break;
    case 'contacts':
      page = id === undefined ? <Contacts can={can} /> : <ContactPage id={id} can={can} />;
      break;
    case 'companies':
      page = id === undefined ? <Companies can={can} /> : <CompanyPage id={id} can={can} />;
      break;
    case 'new-business':
      page = <NewBusiness can={can} />;
      break;
    case 'lists':
      page = id === undefined ? <Lists can={can} /> : <ListPage id={id} can={can} />;
      break;
    case 'import':
      page = <Import can={can} />;
      break;
    case 'email-check':
      page = <AddressCheckPage can={can} />;
      break;
    case 'quality':
      page = <DataQuality can={can} />;
      break;
    case 'duplicates':
      page = <Duplicates can={can} />;
      break;
    case 'fields':
      page = <Fields can={can} />;
      break;
    case 'scripts':
      page = <Playbooks can={can} />;
      break;
    case 'snippets':
      page = <Snippets can={can} />;
      break;
    case 'equipment':
      page = id === undefined ? <Equipment can={can} /> : <EquipmentPage id={id} can={can} />;
      break;
    case 'contracts':
      page = <Contracts can={can} />;
      break;
    case 'changes':
      page = id === undefined ? <Changes can={can} /> : <ChangePage id={id} can={can} />;
      break;
    case 'status':
      page = <StatusPage can={can} />;
      break;
    case 'health':
      page = <Health can={can} />;
      break;
    case 'stock':
      page = <Stock can={can} />;
      break;
    case 'suppliers':
      page = <Suppliers can={can} />;
      break;
    case 'purchase-orders':
      page =
        id === undefined ? <PurchaseOrders can={can} /> : <PurchaseOrderPage id={id} can={can} />;
      break;
    case 'bank-payments':
      page = <BankFiles can={can} />;
      break;
    case 'accounting':
      page = <Accounting can={can} />;
      break;
    case 'withdrawals':
      page = <Withdrawals can={can} />;
      break;
    case 'ways-to-pay':
      page = <WaysToPay can={can} />;
      break;
    case 'money-reports':
      page = <MoneyReports can={can} />;
      break;
    case 'renewals':
      page = <Renewals can={can} />;
      break;
    case 'expenses':
      page = <Expenses can={can} />;
      break;
    case 'emails':
      page = id === undefined ? <Emails can={can} /> : <EmailPage id={id} can={can} />;
      break;
    case 'texts':
      page =
        id === undefined ? <TextCampaigns can={can} /> : <TextCampaignPage id={id} can={can} />;
      break;
    case 'forms':
      page = id === undefined ? <Forms can={can} /> : <FormPage id={id} can={can} />;
      break;
    case 'pages':
      page = id === undefined ? <LandingPages can={can} /> : <LandingPageView id={id} can={can} />;
      break;
    case 'surveys':
      page = id === undefined ? <Surveys can={can} /> : <OwnSurveyPage id={id} can={can} />;
      break;
    case 'reviews':
      page = <Reviews can={can} />;
      break;
    case 'website':
      page = <WebsiteVisits can={can} />;
      break;
    case 'calendar':
      page = <MarketingCalendar can={can} />;
      break;
    case 'social':
      page = <SocialPage can={can} />;
      break;
    case 'posts':
      page = id === undefined ? <MarketingCalendar can={can} /> : <PostPage id={id} can={can} />;
      break;
    case 'gatherings':
      page = id === undefined ? <Gatherings can={can} /> : <GatheringPage id={id} can={can} />;
      break;
    case 'ads':
      page = <Ads can={can} />;
      break;
    case 'income':
      page = <IncomeReport can={can} />;
      break;
    case 'found':
      page = <FindOnline can={can} />;
      break;
    case 'ai-visitors':
      page = <AiVisitors can={can} />;
      break;
    case 'links':
      page = <TrackingLinks can={can} />;
      break;
    case 'campaigns':
      page = id === undefined ? <Campaigns can={can} /> : <CampaignPage id={id} can={can} />;
      break;
    case 'deals':
      page = id === undefined ? <Deals can={can} /> : <DealPage id={id} can={can} />;
      break;
    case 'tasks':
      page = <Tasks can={can} focus={id} />;
      break;
    case 'promises':
      page = <Promises can={can} />;
      break;
    case 'our-ways':
      page = <OurWays can={can} />;
      break;
    case 'projects':
      page = id === undefined ? <Projects can={can} /> : <ProjectPage id={id} can={can} />;
      break;
    case 'visits':
      page = id === undefined ? <Visits can={can} /> : <VisitPage id={id} can={can} />;
      break;
    case 'waiting':
      page = <WhoWaits can={can} />;
      break;
    case 'team-week':
      page = <TeamWeekPage can={can} />;
      break;
    case 'shifts':
      page = <Shifts can={can} />;
      break;
    case 'clock':
      page = <Clock can={can} />;
      break;
    case 'bills':
      page = <Bills can={can} />;
      break;
    case 'firms-with-sam':
      page = <Partners can={can} />;
      break;
    case 'prepaid':
      page = <PrepaidPage can={can} />;
      break;
    case 'gift-cards':
      page = <GiftCards can={can} />;
      break;
    case 'cash-flow':
      page = <CashFlowPage can={can} />;
      break;
    case 'job-profit':
      page = <JobProfitPage can={can} />;
      break;
    case 'quote-report':
      page = <QuoteReportPage can={can} />;
      break;
    case 'ticket-kinds':
      page = <TicketKinds can={can} />;
      break;
    case 'ticket-templates':
      page = <TicketTemplates can={can} />;
      break;
    case 'tickets':
      page = id === undefined ? <Tickets can={can} /> : <TicketPage id={id} can={can} />;
      break;
    case 'inbox':
      page = id === undefined ? <TeamInbox can={can} /> : <MailPage id={id} can={can} />;
      break;
    case 'chats':
      page = id === undefined ? <Chats can={can} /> : <ChatPage id={id} can={can} />;
      break;
    case 'ai-answers':
      page = <AiAnswers can={can} />;
      break;
    case 'help':
      page = id === undefined ? <HelpCentre can={can} /> : <ArticlePage id={id} can={can} />;
      break;
    case 'bookings':
      page = id === undefined ? <Bookings can={can} /> : <BookingPageView id={id} can={can} />;
      break;
    case 'time':
      page = <Time can={can} />;
      break;
    case 'targets':
      page = <Targets can={can} />;
      break;
    case 'money':
      page = id === undefined ? <Money can={can} /> : <InvoicePage id={id} can={can} />;
      break;
    case 'quotes':
      page = id === undefined ? <Quotes can={can} /> : <QuotePage id={id} can={can} />;
      break;
    case 'contracts-to-sign':
      page =
        id === undefined ? (
          <WrittenContracts can={can} />
        ) : (
          <WrittenContractPage key={id} id={id} can={can} />
        );
      break;
    case 'rewards':
      page = <Rewards can={can} partnerId={id} />;
      break;
    case 'connect':
      page = <AllConnections can={can} />;
      break;
    case 'packs':
      page = <StarterPacks can={can} />;
      break;
    case 'browser-add-on':
      page = <BrowserAddon can={can} />;
      break;
    case 'move-in':
      page = <MoveIn can={can} />;
      break;
    case 'shops':
      page = <Shops can={can} />;
      break;
    case 'commission':
      page = <Commission can={can} />;
      break;
    case 'sales-orders':
      page = id === undefined ? <SalesOrders can={can} /> : <SalesOrderPage id={id} can={can} />;
      break;
    case 'repeat':
      page = <RepeatInvoices can={can} />;
      break;
    case 'products':
      page = <Products can={can} />;
      break;
    case 'reports':
      page = <Reports can={can} />;
      break;
    case 'automations':
      page = id === undefined ? <Automations can={can} /> : <AutomationEditor id={id} can={can} />;
      break;
    case 'agents':
      page = id === undefined ? <Agents can={can} /> : <AgentPage id={id} can={can} />;
      break;
    case 'ai-skills':
      page = <AiSkills can={can} />;
      break;
    case 'ai-rules':
      page = <AiRules can={can} />;
      break;
    case 'ai-apps':
      page = <ConnectedApps can={can} />;
      break;
    case 'pdf-layouts':
      page = <PdfLayouts can={can} />;
      break;
    case 'tables':
      page = id === undefined ? <LookupTables can={can} /> : <LookupTablePage id={id} can={can} />;
      break;
    case 'shared':
      page = <SharedValues can={can} />;
      break;
    case 'approvals':
      page = <Approvals can={can} />;
      break;
    case 'calls':
      page = <Calls can={can} id={id} />;
      break;
    case 'call-notes':
      page =
        id === undefined || id.startsWith('new-') ? (
          <CallNotes key={id} can={can} about={id} />
        ) : (
          <CallNotePage key={id} id={id} can={can} />
        );
      break;
    case 'map':
      page = <CustomerMap can={can} />;
      break;
    case 'restore':
      page = <Restore key={id} can={can} chosen={id} />;
      break;
    case 'records':
      page = <Records can={can} objectKey={id} />;
      break;
    case 'team':
      page = <Team me={me.user} />;
      break;
    case 'signin':
      page = <YourSignIn can={can} mustSetUp={mustSetUp} onChange={() => void refresh()} />;
      break;
    case 'settings':
      page = <Settings can={can} aiChanged={reshow} />;
      break;
    case 'pipelines':
      page = <Pipelines can={can} />;
      break;
    case 'scoring':
      page = <Scoring can={can} />;
      break;
    case 'ai-reach':
      page = <AiReach can={can} />;
      break;
    case 'pictures':
      page = <PicturesPage can={can} />;
      break;
    case 'ai-chat':
      page = <AiChat can={can} />;
      break;
    case 'ai':
      page = <AiControl can={can} changed={reshow} />;
      break;
    case 'outside':
      page = <Outside can={can} />;
      break;
    case 'keys':
      page = <ApiKeys can={can} />;
      break;
    case 'google-microsoft':
      page = <OwnAccounts can={can} />;
      break;
    case 'logs':
      page = <LogSending can={can} />;
      break;
    case 'api-guide':
      page = <ApiGuidePage can={can} />;
      break;
    case 'other-programs':
      page = <OtherPrograms can={can} />;
      break;
    case 'hooks':
      page = <Webhooks can={can} />;
      break;
    case 'updates':
      page = <Updates can={can} />;
      break;
    case 'payment-shield':
      page = <PaymentShield can={can} />;
      break;
    case 'for-a-buyer':
      page = <ForABuyer can={can} />;
      break;
    case 'clients-see':
      page = <WhatClientsSee can={can} />;
      break;
    case 'night':
      page = <NightWork can={can} />;
      break;
    case 'rehearsal':
      page = <Rehearsal can={can} />;
      break;
    case 'ai-lessons':
      page = <AiLessons can={can} />;
      break;
    case 'ai-receipts':
      page = <AiReceipts can={can} />;
      break;
    case 'what-left':
      page = <WhatLeft can={can} />;
      break;
    case 'sealed':
      page = <SealedClients can={can} />;
      break;
    case 'copies':
      page = <SafeCopies can={can} />;
      break;
    case 'guide':
      page = <GuidePage about={id} allowed={new Set(allowed.map((m) => m.path))} key={id} />;
      break;
    case 'places':
      page = <Branches can={can} />;
      break;
    case 'get-help':
      page = <GetHelp screen={id ?? 'home'} />;
      break;
    case 'activity':
      page = <Activity />;
      break;
    case 'notifications':
      page = <Notifications onSeen={notes.reload} />;
      break;
    default:
      page = <Home can={can} name={me.user.name} />;
  }

  const newCount = notes.data?.newCount ?? 0;
  const short = allMenu ? null : simple;
  const top =
    short === null
      ? allowed.filter((m) => m.hidden !== true)
      : ['home', ...short.pages, 'settings'].flatMap((p) => allowed.filter((m) => m.path === p));
  const helper = can('ask') && screen !== 'home' && screen !== 'ask' && !mustSetUp;
  const dark =
    theme === 'dark' ||
    (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  return (
    <div className={`shell${helper && helperOpen ? ' helper-open' : ''}`}>
      <nav className="side" aria-label="Main">
        <div className="brand">
          <Logo />
          <span>
            SAM
            <small>Systems and Management</small>
          </span>
        </div>
        <div className="side-scroll">
          {SECTIONS.map((section) => {
            // The short menu is one list, in the order that fits the business.
            const items =
              short !== null
                ? section === ''
                  ? top
                  : []
                : top.filter((m) => (ICONS[m.path]?.[1] ?? 'Admin') === section);
            if (items.length === 0) return null;
            return (
              <div className="side-group" key={section === '' ? 'main' : section}>
                {section === '' ? null : <p className="side-label">{section}</p>}
                <ul>
                  {items.map((m) => {
                    const Icon = (ICONS[m.path] ?? ICONS[m.group ?? ''])?.[0] ?? House;
                    return (
                      <li key={m.path}>
                        <a
                          href={`#/${m.path}`}
                          aria-current={
                            screen === m.path ||
                            (group === m.path && !top.some((t) => t.path === screen))
                              ? 'page'
                              : undefined
                          }
                        >
                          <Icon aria-hidden="true" size={17} strokeWidth={1.9} />
                          {m.label}
                          {m.path === 'notifications' && newCount > 0 ? (
                            <span className="count" aria-label={`${String(newCount)} new`}>
                              {newCount}
                            </span>
                          ) : null}
                        </a>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
          {simple === null ? null : (
            <div className="side-group side-more">
              {simple.pages.includes(screen) || SHOWN_ALWAYS.has(screen) ? null : (
                <button
                  type="button"
                  className="link"
                  onClick={() => void keepInMenu(simple, screen)}
                >
                  Keep this page in my menu
                </button>
              )}
              <button
                type="button"
                className="link"
                onClick={() => {
                  setAllMenu(!allMenu);
                }}
              >
                {allMenu ? 'Show less' : 'Show more'}
              </button>
            </div>
          )}
        </div>
        <div className="me">
          <span className="avatar" aria-hidden="true">
            {initials(me.user.name)}
          </span>
          <span className="me-text">
            <a href={can('users') ? '#/team' : '#/signin'}>{me.user.name}</a>
            <span className="muted"> · {me.user.roleName ?? me.user.role}</span>
          </span>
          <button
            type="button"
            className="link"
            onClick={() => {
              void call('logout').then(() => {
                window.location.hash = '#/home';
                setMe(null);
                setState('login');
              });
            }}
          >
            <LogOut aria-hidden="true" size={15} />
            Sign out
          </button>
        </div>
      </nav>
      <div className="stage">
        <PracticeBanner />
        <MoveNote />
        {can('updates') ? <UpdateBanner page={parts.join('/')} /> : null}
        <div className="topbar">
          <JumpTo pages={allowed.map((m) => ({ path: m.path, label: m.label }))} />
          <div className="topbar-actions">
            {can('currencies') ? (
              <ShowIn canFetch={can('fetchExchangeRates')} onChange={reshow} />
            ) : null}
            <a
              className="icon-button"
              href={screen === 'guide' ? '#/guide' : `#/guide/${screen}`}
              aria-label="How this screen works"
              title="How this screen works"
            >
              <CircleHelp aria-hidden="true" size={18} />
            </a>
            <button
              type="button"
              className="icon-button"
              aria-label={dark ? 'Use light mode' : 'Use dark mode'}
              onClick={toggleTheme}
            >
              {dark ? <Sun aria-hidden="true" size={18} /> : <Moon aria-hidden="true" size={18} />}
            </button>
            {can('notifications') ? (
              <a
                className="icon-button"
                href="#/notifications"
                aria-label={
                  newCount > 0
                    ? `Open notifications, ${String(newCount)} new`
                    : 'Open notifications'
                }
              >
                <Bell aria-hidden="true" size={18} />
                {newCount > 0 ? <span className="dot" aria-hidden="true" /> : null}
              </a>
            ) : null}
            <span className="avatar" title={me.user.name} aria-hidden="true">
              {initials(me.user.name)}
            </span>
          </div>
        </div>
        <main className="main" key={`${screen} ${String(shown)}`}>
          <AiStoppedNote place={parts.join('/')} />
          <StillEnglish screen={screen} />
          {page}
        </main>
      </div>
      {helper ? (
        <HelperBubble screen={screen} can={can} open={helperOpen} onOpenChange={setHelperOpen} />
      ) : null}
    </div>
  );
}

/** The pages in public/legal, which open without signing in. */
const LEGAL = [
  ['terms', 'Terms of use'],
  ['privacy', 'Privacy notice'],
  ['your-data', 'What stays and what leaves'],
  ['data-agreement', 'Data agreement'],
  ['services', 'Outside services'],
] as const;

function SignIn({ setup, onDone }: { setup: boolean; onDone: () => void }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // Two-step sign-in: after the right password, the code from the authenticator app.
  const [askCode, setAskCode] = useState(false);
  const [code, setCode] = useState('');
  const { busy, error, run } = useAction();
  return (
    <div className="signin">
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          let needsCode = false;
          void run(async () => {
            if (setup) {
              await call('setup', { name, email, password });
              return;
            }
            const r = await call<{ needsCode?: boolean }>(
              'login',
              askCode ? { email, password, code } : { email, password },
            );
            needsCode = r.needsCode === true;
          }).then((ok) => {
            if (needsCode) setAskCode(true);
            else if (ok) onDone();
          });
        }}
      >
        <Axolotl size={132} />
        <div className="brand big">
          <Logo size={40} /> SAM
        </div>
        <h1>{setup ? 'Welcome! Create the owner account' : 'Sign in'}</h1>
        {setup ? (
          <Field label="Your name">
            <input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
              }}
              required
              autoComplete="name"
            />
          </Field>
        ) : null}
        <Field label="Email">
          <input
            type="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
            required
            autoComplete="email"
          />
        </Field>
        <Field label="Password">
          <input
            type="password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
            }}
            required
            minLength={setup ? 10 : 1}
            autoComplete={setup ? 'new-password' : 'current-password'}
          />
        </Field>
        {askCode ? (
          <Field label="6-digit code from your authenticator app (or a recovery code)">
            <input
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
              }}
              required
              autoFocus
              inputMode="numeric"
              autoComplete="one-time-code"
            />
          </Field>
        ) : null}
        <ErrorNote error={error} />
        <button type="submit" className="primary" disabled={busy}>
          {setup ? 'Create account' : 'Sign in'}
        </button>
        {setup ? null : <PasskeySignIn onDone={onDone} />}
        {setup ? null : <OwnSignInButtons onDone={onDone} />}
        <p className="muted small">
          {LEGAL.map(([page, name], i) => (
            <span key={page}>
              {i === 0 ? '' : ' · '}
              <a href={`/legal/${page}.html`} target="_blank" rel="noreferrer">
                {name}
              </a>
            </span>
          ))}
        </p>
      </form>
    </div>
  );
}
