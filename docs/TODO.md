# TODO

Elenco interno delle cose da fare su fic-invoicing. Sostituisce Stubwise, scollegato il 2026-12-01.

Formato: una voce per riga, `- [ ]` da fare, `- [x]` fatta. Le voci fatte si spostano in "Fatto" con la data.

## Da fare

_Nessuna voce aperta. Al momento dello scollegamento Stubwise non aveva ticket aperti né voci di backlog._

## Backlog / idee

_Vuoto._

## Fatto

- [x] 2026-12-10 Fatture provvisorie: `provisional` alla creazione, `PATCH /api/v1/invoices/{id}` per confermare, azione "Confirm amount" nel pannello, avviso in overview (design: `docs/superpowers/specs/2026-12-10-provisional-invoices-design.md`)

Ticket chiusi su Stubwise (progetto `fattureincloud`), riportati per storico:

- [x] #1 UI and UX redesign: Milano Moderna
- [x] #2 Admin: delete every invoice type, hide deleted from All, in-admin API reference
- [x] #3 Fatture in Cloud accounts, companies and projects (inherited settings, tenant → project)
- [x] #4 App Store payouts: invoices to Apple from the financial reports
- [x] #5 Apple developer accounts shared by projects (one invoice per report, one line per app)
- [x] #6 Apple: assign apps to projects, link products to their app automatically
- [x] #7 Apple: riga fattura per app con nome e descrizione propri
- [x] #8 Admin: secondo fattore con passkey o app Authenticator
- [x] #9 Code review: fix dei bug trovati + stati di caricamento
