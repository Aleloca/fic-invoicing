# Fatture provvisorie: emissione all'acquisto, importo confermato da Stripe

Data: 2026-12-10. Repository coinvolti: `fic-invoicing` (questo) e `mythicvoices/mythic-voices-webapp`.

## Perché

Le fatture di MythicVoices devono riportare, al centesimo, il lordo in EUR che Stripe registra per l'addebito
(`balance_transaction.amount` della charge, prima delle commissioni). I pagamenti sono in USD e Stripe li cattura con
`capture_method: automatic_async`: la balance transaction nasce qualche secondo dopo il pagamento. Quando arriva
`checkout.session.completed` (ricariche) o `invoice.paid` (abbonamenti) spesso non c'è ancora, e MythicVoices ripiega
sul cambio BCE (`lib/invoice-amount.ts`, fonte `ecb_fallback`).

Caso reale: fattura 2/MV del 2026-12-06, $20 → €18,52 al cambio BCE 0,92584, contro €18,47 di Stripe (cambio 0,923596).
Corretta a mano il 2026-12-10 su FIC e nei due database.

## Decisione dell'utente

La fattura si emette **subito**, al momento dell'acquisto, come fattura **provvisoria**; quando Stripe pubblica la
balance transaction (`charge.updated`) l'importo viene **aggiornato** e la fattura **confermata**. Alternative scartate
dall'utente: emettere solo su `charge.updated`; passare alla cattura sincrona (`capture_method: automatic`).

## Obiettivi

- Ogni fattura emessa da MythicVoices, una volta confermata, ha l'importo uguale al lordo EUR di Stripe.
- Il numero e la data della fattura restano quelli dell'acquisto.
- Una fattura provvisoria non va mai allo SdI finché non è confermata.
- Nessuna fattura persa se `charge.updated` non arriva o arriva prima della creazione della fattura.

## Non obiettivi

- Nessuna modifica al calcolo dell'importo per le fatture ad Apple.
- Nessuna modifica generica di fatture (descrizione, cliente, righe): solo l'importo di una fattura provvisoria.
- Niente cambio di `capture_method` su Stripe.

## Anti-obiettivi

- Modificare una fattura già inviata allo SdI o bloccata su FIC.
- Confermare in automatico un importo che non viene da Stripe (cambio BCE) senza che un umano lo veda.

## Approcci considerati

1. **Provvisoria subito, aggiornata su `charge.updated`** (scelto dall'utente). Numero e data all'acquisto; serve una
   funzione di modifica in fic-invoicing e un nuovo evento in MythicVoices.
2. Emettere solo su `charge.updated`. Nessuna modifica a fic-invoicing, ma la fattura non esiste finché Stripe non
   ha l'importo e il numero non è assegnato all'acquisto.
3. Cattura sincrona (`automatic`): la balance transaction c'è già alla fine del checkout, il codice attuale basta.
   Scartata dall'utente.

## Design: fic-invoicing

### Modello

`Invoice` riceve `provisional Boolean @default(false)` (migrazione Prisma). Una fattura provvisoria è una fattura
`ISSUED` come le altre (numero, documento FIC, PDF), con il flag acceso. Lo stato non cambia: nessun nuovo valore di
`InvoiceStatus`, per non toccare filtri, conteggi e totali esistenti. *(Scelta mia: un nuovo stato avrebbe toccato
ogni punto che ragiona sugli stati.)*

### API

- `POST /api/v1/invoices` accetta il campo opzionale `provisional: boolean` (default `false`). Con `provisional: true`
  la fattura si crea normalmente ma **non** viene inviata allo SdI anche se `sendToSdi` è attivo. Idempotenza invariata:
  una seconda chiamata con la stessa chiave restituisce la fattura esistente.
- Nuovo `PATCH /api/v1/invoices/{id}` con corpo `{ "amountCents": <int>, "confirm": true }`:
  - `amountCents` opzionale: se diverso da quello attuale, aggiorna il documento su FIC (PUT di `items_list` e
    `payments_list` con il nuovo importo, come fatto a mano per la 2/MV) e poi la riga in database;
  - `confirm: true` spegne `provisional` e, se `sendToSdi` è attivo per il progetto, invia allo SdI come farebbe la
    creazione;
  - risponde con l'oggetto fattura, come `GET`.
- Errori del PATCH (codici nello stile esistente):
  - `409 invoice_not_provisional` se la fattura non è provvisoria (già confermata): un PATCH ripetuto con lo stesso
    importo su una fattura già confermata con quell'importo risponde invece `200` con la fattura, per rendere idempotenti
    i retry del webhook. *(Scelta mia.)*
  - `409 invoice_locked` se su FIC il documento risulta inviato allo SdI (`ei_status` diverso da `not_sent`) o bloccato.
  - `409` se la fattura non è `ISSUED` o è in dry run (in dry run non c'è documento FIC: il PATCH aggiorna solo il
    database e conferma). *(Scelta mia per il dry run: così MythicVoices può collaudare il flusso.)*
  - `422 validation_error` se l'importo non è un intero positivo.
- Prima di modificare il documento, controllo dei totali come alla creazione (`assertPaymentsMatchTotals`), per non
  lasciare su FIC un documento con pagamenti incoerenti.
- Il PUT verso FIC riusa il token dell'azienda che ha emesso la fattura (`companyOfInvoice`), con refresh normale.
- Una fattura con una sola riga è il caso supportato: con più righe (oggi solo fatture Apple, escluse) il PATCH
  risponde `409`. *(Scelta mia.)*
- `openapi.yaml`, la guida API in admin e `get_api_guide` documentano campo e endpoint.

### Segno visibile su Fatture in Cloud (decisione dell'utente)

L'invio allo SdI della company di MythicVoices resta **manuale** da Fatture in Cloud (`sendToSdi` spento). Per non
inviare per errore una fattura provvisoria, il documento FIC porta un segno visibile finché non è confermato:

- alla creazione con `provisional: true`, l'oggetto interno (`subject`, non stampato sul PDF) diventa
  `PROVVISORIA · <marker>` invece del solo `<marker>` (`invoiceMarker`);
- alla conferma, il PUT verso FIC riporta `subject` al solo `<marker>`;
- la ricerca del documento in caso di esito incerto (`findIssuedDocumentBySubject`) accetta entrambe le forme.

`sendToSdi` resta comunque rispettato: se un giorno viene acceso, una fattura provvisoria non parte allo SdI prima
della conferma.

### Pannello, MCP e plugin

- Lista e dettaglio fattura mostrano un'etichetta "Provvisoria".
- `get_invoice` e `list_invoices` espongono `provisional`.
- `get_overview` segnala le fatture provvisorie più vecchie di 24 ore come cosa da guardare: vuol dire che la conferma
  non è arrivata. *(Scelta mia sulla soglia.)*
- Il dettaglio di una fattura provvisoria nel pannello ha un'azione **"Conferma importo"**: campo importo (precompilato
  con quello attuale) e conferma, che chiama la stessa logica del PATCH. Serve per il caso in cui Stripe non pubblica
  mai la balance transaction: l'umano può confermare l'importo BCE così com'è o correggerlo. *(Scelta mia.)*
- Nessun nuovo tool MCP per modificare l'importo. *(Scelta mia; si può aggiungere dopo.)*

## Design: MythicVoices

### Emissione

`issueInvoice` (`lib/billing/invoice-issue.ts`) resta l'unico punto di emissione, per ricariche e abbonamenti. Se
`resolveInvoiceEurAmount` restituisce `stripe_balance_transaction` o `stripe_charge`, l'importo è definitivo e la
fattura si crea come oggi (non provvisoria). Se restituisce `ecb_fallback`, la fattura si crea con
`provisional: true` e l'importo BCE.

Eccezione: se il pagamento non ha un payment intent (l'`idempotencyKey` ricade sull'id della checkout session o della
fattura Stripe), la fattura si crea **definitiva** come oggi, perché né il webhook né il cron potrebbero confermarla.
*(Scelta mia.)*

Il modello locale `Invoice` riceve `provisional Boolean @default(false)`. Il valore si scrive **dalla richiesta**,
anche sulla riga `FAILED` del ramo di errore: se la creazione va in timeout, fic-invoicing può avere comunque una
fattura provvisoria `ISSUED`, e il recupero periodico deve poterla trovare. Quando arriva una risposta del servizio,
la riga locale la rispecchia. *(Scelta mia.)*

### Conferma su `charge.updated`

- Il webhook gestisce `charge.updated`. Se la charge ha un `payment_intent` e una `balance_transaction`, cerca la
  `Invoice` locale con `idempotencyKey` uguale al payment intent e `provisional = true`. Se non c'è, l'evento si ignora
  (succede per le fatture già definitive e per ogni altro aggiornamento della charge).
- Recupera la balance transaction espansa (l'evento può portarla come id), e se è in EUR chiama il PATCH con
  `amountCents = balance_transaction.amount` e `confirm: true`; aggiorna la riga locale con la risposta.
- Errori transitori (rete, 5xx) fanno fallire il webhook, così Stripe lo ripete; errori permanenti (`409
  invoice_locked`) si registrano nei log e non si ripetono, come per gli altri eventi
  (`webhookFailureKind`).
- **Ordine degli eventi**: `charge.updated` può arrivare prima che la fattura provvisoria sia creata. In quel caso
  l'evento non trova nulla e il recupero periodico (sotto) chiude il caso. *(Scelta mia: più semplice di una coda.)*

### Recupero periodico

Un cron (nel route `app/api/cron/credits` esistente o in uno nuovo, a scelta del builder secondo le convenzioni del
repo), ogni 15 minuti:

- prende le fatture locali `provisional = true` create da più di 5 minuti, in qualsiasi stato purché abbiano un
  `invoicingId` (le `FAILED` senza `invoicingId` seguono il retry esistente);
- per ognuna legge prima la fattura remota (`GET /api/v1/invoices/{id}`) e la rispecchia in locale: se è già
  confermata (per esempio da un umano dal pannello, con l'importo BCE o corretto) o non è `ISSUED`, la riga locale si
  allinea e il caso si chiude, senza PATCH. Lo stesso vale per il webhook quando il PATCH risponde
  `409 invoice_not_provisional`: si rilegge la remota e la si rispecchia. *(Scelta mia: così nessuna riga resta
  provvisoria per sempre.)*
- altrimenti recupera il payment intent con `latest_charge.balance_transaction` espanso (lo stesso
  `stripePaymentIntentRetriever`);
- se la balance transaction c'è ed è in EUR, chiama il PATCH come sopra;
- se non c'è, non fa nulla: dopo 24 ore la fattura compare in `get_overview` di fic-invoicing e un umano decide.
  Nessuna conferma automatica dell'importo BCE (anti-obiettivo).

### Cosa vede il cliente (decisione dell'utente)

Una fattura provvisoria compare nell'elenco fatture dell'utente (`app/api/invoices/route.ts` e la pagina che lo usa)
come **"in elaborazione"**, senza download. Il download del PDF (`app/api/invoices/[id]/download/route.ts`) risponde
con un errore esplicito finché la fattura è provvisoria, e si sblocca alla conferma. Lo stesso vale per il pulsante
PDF nel pannello admin di MythicVoices (che però mostra l'etichetta "Provvisoria") e per l'export GDPR
(`gdpr-export.ts`), che include la fattura con il suo stato ma non il PDF finché è provvisoria. *(Le ultime due sono
scelte mie, coerenti con la decisione.)*

### Configurazione Stripe

L'endpoint webhook live `we_1STXDYC5ZN81Lo1TwJl92nc1` (`https://mythicvoices.com/api/stripe/webhook`) va iscritto
anche a `charge.updated`, e così l'endpoint di test se esiste. È un'operazione da fare al rilascio, con conferma
dell'utente.

## Rilascio

1. fic-invoicing: migrazione, endpoint, pannello/MCP; deploy. Il campo `provisional` è opzionale, quindi MythicVoices
   attuale continua a funzionare.
2. MythicVoices: migrazione locale, emissione provvisoria, gestione `charge.updated`, cron; deploy.
3. Stripe: aggiunta di `charge.updated` al webhook.

## Test

- fic-invoicing: integrazione su creazione provvisoria (niente invio SdI anche con `sendToSdi`), PATCH con cambio
  importo (PUT verso il mock FIC, totali, database), PATCH di sola conferma, idempotenza del PATCH ripetuto, documento
  bloccato, dry run, fattura non provvisoria.
- MythicVoices: unit su `issueInvoice` (provvisoria solo con `ecb_fallback`), sul gestore di `charge.updated` (trovata,
  non trovata, balance transaction non EUR, errore permanente) e sul recupero periodico.

## Lasciato al builder

- Nomi interni, struttura dei moduli, migrazioni secondo le convenzioni di ciascun repo.
- Dove mettere il cron in MythicVoices e come proteggerlo (come i cron esistenti).
- Testi del pannello.
