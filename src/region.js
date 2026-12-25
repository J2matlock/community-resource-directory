// Everything specific to this community, in one place. To run the directory
// for another area, change this file, then run `npm run apply-region` to
// update the crisis bar, site name and help line on every page.

export const REGION = {
  siteName: 'Southern ADK Help',
  shortName: 'ADK Help', // under the home-screen icon (12 characters or fewer)
  siteUrl: 'https://southernadkhelp.org',
  get domain() { return new URL(this.siteUrl).hostname; },
  timezone: 'America/New_York',
  stateCode: 'NY',
  stateName: 'New York',
  countyLabel: 'County',
  get towns() { return Object.keys(this.townCounty); },
  tagline: 'Free and low-cost help in Warren, Washington and Saratoga Counties, NY',

  // Counties people can filter by. "Regional" (serves everywhere) is added automatically.
  counties: ['Warren', 'Washington', 'Saratoga'],

  // Town → county, so the import and admin forms can fill in the county from an address.
  townCounty: {
    'Glens Falls': 'Warren', Queensbury: 'Warren', 'Lake George': 'Warren', Warrensburg: 'Warren',
    Johnsburg: 'Warren', 'Stony Creek': 'Warren', Thurman: 'Warren', 'Bolton Landing': 'Warren',
    Hague: 'Warren', Horicon: 'Warren', Chester: 'Warren', Pottersville: 'Warren',
    Bolton: 'Warren', Chestertown: 'Warren', 'Lake Luzerne': 'Warren', 'Diamond Point': 'Warren',
    'North Creek': 'Warren', 'Brant Lake': 'Warren',
    'Hudson Falls': 'Washington', 'Fort Edward': 'Washington', Cambridge: 'Washington',
    Granville: 'Washington', Greenwich: 'Washington', Salem: 'Washington', Whitehall: 'Washington',
    'Fort Ann': 'Washington', Argyle: 'Washington', Kingsbury: 'Washington',
    Hartford: 'Washington', Hebron: 'Washington', Putnam: 'Washington', Dresden: 'Washington',
    Hampton: 'Washington', Jackson: 'Washington', Easton: 'Washington', 'Putnam Station': 'Washington',
    Hadley: 'Saratoga', Greenfield: 'Saratoga', Northumberland: 'Saratoga', Milton: 'Saratoga',
    Providence: 'Saratoga', Day: 'Saratoga', Edinburg: 'Saratoga', Charlton: 'Saratoga',
    Saratoga: 'Saratoga', Ballston: 'Saratoga', 'Half Moon': 'Saratoga',
    'Saratoga Springs': 'Saratoga', 'Ballston Spa': 'Saratoga', Malta: 'Saratoga',
    Gansevoort: 'Saratoga', 'South Glens Falls': 'Saratoga', Moreau: 'Saratoga',
    'Clifton Park': 'Saratoga', Mechanicville: 'Saratoga', Corinth: 'Saratoga', Wilton: 'Saratoga',
    Halfmoon: 'Saratoga', Schuylerville: 'Saratoga', Stillwater: 'Saratoga', Waterford: 'Saratoga',
    'Greenfield Center': 'Saratoga', 'Rock City Falls': 'Saratoga',
    'Burnt Hills': 'Saratoga', 'Ballston Lake': 'Saratoga', Rexford: 'Saratoga', Galway: 'Saratoga', Victory: 'Saratoga',
  },

  // Nearby cities outside the area. Listings there get an "Outside the area" note.
  outOfAreaTowns: ['Albany', 'Schenectady', 'Rotterdam', 'Troy', 'Plattsburgh'],
  outOfAreaNote: 'Outside Warren, Washington and Saratoga Counties',

  // The help line shown when someone can't find what they need.
  fallback24h: { phone: '211', label: '211neny.org', url: 'https://www.211neny.org/' },
  get fallback() {
    const { phone, label, url } = this.fallback24h;
    return { phone, webLabel: label, webUrl: url };
  },

  // Shared mobile crisis line published by Warren/Washington and Saratoga Counties.
  mobileCrisis: {
    href: 'tel:+15182925499',
    number: '(518) 292-5499',
    hoursNote: 'Weekdays 7 AM–11 PM, weekends 11 AM–7 PM, holidays 10 AM–6 PM. After hours, call or text 988, or call 911 in an emergency.',
  },

  // Additional emergency resources shown outside the shared crisis bar.
  emergencyResources: [
    { title: 'Crisis Text Line', links: [{ href: 'sms:741741?body=HOME', label: 'Text HOME to 741741' }] },
    { title: 'National Domestic Violence Hotline', links: [
      { href: 'tel:+18007997233', label: 'Call 1-800-799-7233' },
      { href: 'sms:88788?body=START', label: 'Text START to 88788' },
    ] },
    { title: 'NY HOPEline', note: 'Help with alcohol, drugs or gambling.',
      links: [{ href: 'tel:+18778467369', label: 'Call 1-877-846-7369' }] },
  ],

  // The red crisis bar on every page. `wide: true` items show on computers only.
  crisis: [
    {
      title: 'In crisis?',
      items: [
        { href: 'tel:988', number: '988', label: 'Call', role: 'support', flyerLabel: 'Call or text: mental health or substance use crisis' },
        { href: 'sms:988', number: '988', label: 'Text', role: 'support' },
        { href: 'https://988lifeline.org/chat/', number: '988', label: 'Chat' },
        { href: 'tel:911', number: '911', label: 'Emergency', role: 'emergency' },
        { note: 'Can\'t call from this computer? Dial 911 from any phone.', wide: true },
      ],
    },
    {
      kind: 'dv', title: 'Domestic violence, 24 hours:',
      items: [
        { href: 'tel:+15187939496', number: '(518) 793-9496', label: 'Warren & Washington', flyerLabel: 'Domestic violence, Warren & Washington', srPrefix: 'Domestic violence hotline, ' },
        { href: 'tel:+15185848188', number: '(518) 584-8188', label: 'Saratoga', flyerLabel: 'Domestic violence, Saratoga', srPrefix: 'Domestic violence hotline, ' },
      ],
    },
  ],
};
