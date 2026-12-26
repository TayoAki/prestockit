// Every string of the summary email, in English, French and Spanish.
export const copy = {
  en: {
    weekly: "Weekly summary",
    monthly: "Monthly summary",
    subject: (kind, shop, range) => kind + " for " + shop + ": " + range,
    range: (from, to) => from + " to " + to,
    utc: "Dates and totals use UTC days.",
    alerts: "Restock alerts",
    signups: "New requests",
    sent: "Alerts sent",
    failed: "Alerts that could not be delivered",
    withdrawn: "Requests withdrawn by buyers",
    waiting: "Buyers waiting now",
    previous: (n) => "previous period: " + n,
    top: "Most wanted items right now",
    topLine: (title, waiting, units) =>
      title + ": " + waiting + " waiting, " + units + " units",
    noWaiting: "Nobody is waiting for a restock right now.",
    preorders: "Preorders",
    orders: "Preorder orders",
    units: "Preorder units",
    atLeast: (n) => "at least " + n,
    preordersUnavailable:
      "Preorder totals could not be read from Shopify for this period. Open the orders report in the app for the current figures.",
    recovered: "Orders recovered by restock alerts",
    recoveredLine: (orders, units, amount) =>
      orders + " orders, " + units + " units, " + amount,
    recoveredNone: "No recovered orders in this period.",
    footer: (shop) =>
      "You receive this email because summary emails are switched on in PreStockIt for " +
      shop +
      ". The store owner can switch them off in the app under Summary emails.",
  },
  fr: {
    weekly: "Résumé hebdomadaire",
    monthly: "Résumé mensuel",
    subject: (kind, shop, range) => kind + " pour " + shop + " : " + range,
    range: (from, to) => "du " + from + " au " + to,
    utc: "Les dates et les totaux utilisent des jours UTC.",
    alerts: "Alertes de réassort",
    signups: "Nouvelles demandes",
    sent: "Alertes envoyées",
    failed: "Alertes non distribuées",
    withdrawn: "Demandes retirées par les acheteurs",
    waiting: "Acheteurs en attente actuellement",
    previous: (n) => "période précédente : " + n,
    top: "Articles les plus demandés actuellement",
    topLine: (title, waiting, units) =>
      title + " : " + waiting + " en attente, " + units + " unités",
    noWaiting: "Personne n’attend de réassort pour le moment.",
    preorders: "Précommandes",
    orders: "Commandes en précommande",
    units: "Unités précommandées",
    atLeast: (n) => "au moins " + n,
    preordersUnavailable:
      "Les totaux de précommandes n’ont pas pu être lus depuis Shopify pour cette période. Ouvrez le rapport des commandes dans l’application pour les chiffres actuels.",
    recovered: "Commandes récupérées grâce aux alertes de réassort",
    recoveredLine: (orders, units, amount) =>
      orders + " commandes, " + units + " unités, " + amount,
    recoveredNone: "Aucune commande récupérée sur cette période.",
    footer: (shop) =>
      "Vous recevez cet e-mail parce que les e-mails de résumé sont activés dans PreStockIt pour " +
      shop +
      ". Le propriétaire de la boutique peut les désactiver dans l’application, rubrique E-mails de résumé.",
  },
  es: {
    weekly: "Resumen semanal",
    monthly: "Resumen mensual",
    subject: (kind, shop, range) => kind + " de " + shop + ": " + range,
    range: (from, to) => "del " + from + " al " + to,
    utc: "Las fechas y los totales usan días UTC.",
    alerts: "Avisos de reposición",
    signups: "Solicitudes nuevas",
    sent: "Avisos enviados",
    failed: "Avisos que no se pudieron entregar",
    withdrawn: "Solicitudes retiradas por compradores",
    waiting: "Compradores en espera ahora",
    previous: (n) => "periodo anterior: " + n,
    top: "Artículos más solicitados ahora",
    topLine: (title, waiting, units) =>
      title + ": " + waiting + " en espera, " + units + " unidades",
    noWaiting: "Nadie espera una reposición en este momento.",
    preorders: "Pedidos anticipados",
    orders: "Pedidos anticipados",
    units: "Unidades reservadas",
    atLeast: (n) => "al menos " + n,
    preordersUnavailable:
      "No se pudieron leer los totales de pedidos anticipados desde Shopify para este periodo. Abre el informe de pedidos en la aplicación para ver las cifras actuales.",
    recovered: "Pedidos recuperados por avisos de reposición",
    recoveredLine: (orders, units, amount) =>
      orders + " pedidos, " + units + " unidades, " + amount,
    recoveredNone: "No hay pedidos recuperados en este periodo.",
    footer: (shop) =>
      "Recibes este correo porque los correos de resumen están activados en PreStockIt para " +
      shop +
      ". El propietario de la tienda puede desactivarlos en la aplicación, en Correos de resumen.",
  },
};
