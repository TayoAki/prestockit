// Merchant-facing text of the usage warning email, in English, French and
// Spanish. The dashboard card carries its own copy in panel.html.
const money = (amount) =>
  "$" +
  (Math.round(amount * 100) === amount * 100
    ? amount.toFixed(2)
    : String(amount));

const copy = {
  en: {
    things: { orders: "preorder orders", alerts: "restock alerts" },
    subject: (percent, thing) =>
      percent === 100
        ? `You have used all the ${thing} included in your plan`
        : `You have used 80% of the ${thing} included in your plan`,
    used: (used, limit, thing) =>
      `At least ${used} of ${limit} ${thing} used in the current period.`,
    pause: {
      orders: [
        "When the limit is reached, new preorders pause until the next period. Orders already placed are not affected.",
        "The limit is reached. New preorders are paused until the next period. Orders already placed are not affected.",
      ],
      alerts: [
        "When the limit is reached, new alert signups pause until the next period. Alerts already queued are still sent.",
        "The limit is reached. New alert signups are paused until the next period. Alerts already queued are still sent.",
      ],
    },
    open: {
      orders: [
        "Pausing at the limit is not switched on yet, so new preorders continue past the limit at no extra cost. Orders already placed are not affected.",
        "The limit is reached. Pausing at the limit is not switched on yet, so new preorders continue and the extra ones are not billed. Orders already placed are not affected.",
      ],
      alerts: [
        "Pausing at the limit is not switched on yet, so new alert signups continue past the limit at no extra cost. Alerts already queued are still sent.",
        "The limit is reached. Pausing at the limit is not switched on yet, so new alert signups continue and the extra alerts are not billed. Alerts already queued are still sent.",
      ],
    },
    overage: (unit) => [
      `You chose to keep going above the limit. Each extra unit costs ${unit}.`,
      `The limit is reached. As you chose, each extra unit is billed at ${unit}.`,
    ],
    never:
      "Your plan never changes automatically. You can change this choice, or pick another plan, in the app at any time.",
    link: "Open the app:",
  },
  fr: {
    things: {
      orders: "précommandes",
      alerts: "alertes de réapprovisionnement",
    },
    subject: (percent, thing) =>
      percent === 100
        ? `Vous avez utilisé toutes les ${thing} incluses dans votre forfait`
        : `Vous avez utilisé 80 % des ${thing} incluses dans votre forfait`,
    used: (used, limit, thing) =>
      `Au moins ${used} ${thing} utilisées sur ${limit} pour la période en cours.`,
    pause: {
      orders: [
        "Une fois la limite atteinte, les nouvelles précommandes sont suspendues jusqu’à la période suivante. Les commandes déjà passées ne sont pas concernées.",
        "La limite est atteinte. Les nouvelles précommandes sont suspendues jusqu’à la période suivante. Les commandes déjà passées ne sont pas concernées.",
      ],
      alerts: [
        "Une fois la limite atteinte, les nouvelles inscriptions aux alertes sont suspendues jusqu’à la période suivante. Les alertes déjà en file d’attente sont tout de même envoyées.",
        "La limite est atteinte. Les nouvelles inscriptions aux alertes sont suspendues jusqu’à la période suivante. Les alertes déjà en file d’attente sont tout de même envoyées.",
      ],
    },
    open: {
      orders: [
        "La suspension à la limite n’est pas encore activée : les nouvelles précommandes continuent donc au-delà de la limite, sans frais supplémentaires. Les commandes déjà passées ne sont pas concernées.",
        "La limite est atteinte. La suspension à la limite n’est pas encore activée : les nouvelles précommandes continuent et celles en supplément ne sont pas facturées. Les commandes déjà passées ne sont pas concernées.",
      ],
      alerts: [
        "La suspension à la limite n’est pas encore activée : les nouvelles inscriptions aux alertes continuent donc au-delà de la limite, sans frais supplémentaires. Les alertes déjà en file d’attente sont tout de même envoyées.",
        "La limite est atteinte. La suspension à la limite n’est pas encore activée : les nouvelles inscriptions aux alertes continuent et les alertes en supplément ne sont pas facturées. Les alertes déjà en file d’attente sont tout de même envoyées.",
      ],
    },
    overage: (unit) => [
      `Vous avez choisi de continuer au-delà de la limite. Chaque unité supplémentaire coûte ${unit}.`,
      `La limite est atteinte. Comme vous l’avez choisi, chaque unité supplémentaire est facturée ${unit}.`,
    ],
    never:
      "Votre forfait ne change jamais automatiquement. Vous pouvez modifier ce choix ou sélectionner un autre forfait dans l’application à tout moment.",
    link: "Ouvrir l’application :",
  },
  es: {
    things: { orders: "pedidos anticipados", alerts: "alertas de reposición" },
    subject: (percent, thing) =>
      percent === 100
        ? `Ha usado todos los ${thing} incluidos en su plan`
        : `Ha usado el 80 % de los ${thing} incluidos en su plan`,
    used: (used, limit, thing) =>
      `Al menos ${used} de ${limit} ${thing} usados en el periodo actual.`,
    pause: {
      orders: [
        "Al alcanzar el límite, los nuevos pedidos anticipados se pausan hasta el siguiente periodo. Los pedidos ya realizados no se ven afectados.",
        "Se alcanzó el límite. Los nuevos pedidos anticipados están en pausa hasta el siguiente periodo. Los pedidos ya realizados no se ven afectados.",
      ],
      alerts: [
        "Al alcanzar el límite, los nuevos registros de alertas se pausan hasta el siguiente periodo. Las alertas ya en cola se envían igualmente.",
        "Se alcanzó el límite. Los nuevos registros de alertas están en pausa hasta el siguiente periodo. Las alertas ya en cola se envían igualmente.",
      ],
    },
    open: {
      orders: [
        "La pausa al llegar al límite aún no está activada, por lo que los nuevos pedidos anticipados continúan por encima del límite sin costo adicional. Los pedidos ya realizados no se ven afectados.",
        "Se alcanzó el límite. La pausa al llegar al límite aún no está activada, por lo que los nuevos pedidos anticipados continúan y los adicionales no se facturan. Los pedidos ya realizados no se ven afectados.",
      ],
      alerts: [
        "La pausa al llegar al límite aún no está activada, por lo que los nuevos registros de alertas continúan por encima del límite sin costo adicional. Las alertas ya en cola se envían igualmente.",
        "Se alcanzó el límite. La pausa al llegar al límite aún no está activada, por lo que los nuevos registros de alertas continúan y las alertas adicionales no se facturan. Las alertas ya en cola se envían igualmente.",
      ],
    },
    overage: (unit) => [
      `Eligió continuar por encima del límite. Cada unidad adicional cuesta ${unit}.`,
      `Se alcanzó el límite. Como eligió, cada unidad adicional se factura a ${unit}.`,
    ],
    never:
      "Su plan nunca cambia automáticamente. Puede cambiar esta elección o seleccionar otro plan en la aplicación en cualquier momento.",
    link: "Abrir la aplicación:",
  },
};
// Spanish "alertas" is feminine.
copy.es.subjectAlerts = (percent) =>
  percent === 100
    ? "Ha usado todas las alertas de reposición incluidas en su plan"
    : "Ha usado el 80 % de las alertas de reposición incluidas en su plan";

// `enforced` says whether the storefront really pauses at a limit (see
// `wiring` in meter.js). Without it nothing is described as paused.
function one(
  language,
  { kind, reached, used, limit, overage, unit, shop, enforced },
) {
  const t = copy[language];
  const thing = t.things[kind];
  const index = reached === 100 ? 1 : 0;
  const subject =
    language === "es" && kind === "alerts"
      ? t.subjectAlerts(reached)
      : t.subject(reached, thing);
  const text = [
    subject + ".",
    language === "es" && kind === "alerts"
      ? `Al menos ${used} de ${limit} ${thing} usadas en el periodo actual.`
      : t.used(used, limit, thing),
    overage && unit != null
      ? t.overage(money(unit))[index]
      : (enforced ? t.pause : t.open)[kind][index],
    t.never,
    t.link + " https://" + shop + "/admin/apps",
  ].join("\n\n");
  return { subject, text };
}

// language is the owner's saved choice. Until there is one, the message
// carries all three languages.
export function warning(language, details) {
  if (Object.hasOwn(copy, language ?? "")) return one(language, details);
  const parts = ["en", "fr", "es"].map((code) => one(code, details));
  return {
    subject: parts[0].subject,
    text: parts.map((part) => part.text).join("\n\n----------\n\n"),
  };
}
