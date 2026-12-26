// Merchant-facing words for the first-results card. There is deliberately
// no review wording here: the only review request is Shopify's own prompt.
export const copy = {
  en: {
    heading: "First results",
    intro: "How long it took from install to each first result.",
    kinds: {
      preorder_order: "First preorder order",
      alert_sent: "First stock alert sent",
      recovered_sale: "First sale recovered by an alert",
    },
    hints: {
      preorder_order:
        "Not yet. Publish a preorder offer and check that the button shows on the product page.",
      alert_sent:
        "Not yet. Alerts go out when a product with waiting signups is back in stock.",
      recovered_sale:
        "Not yet. This appears when a buyer orders an item after receiving its alert.",
    },
    sameDay: "reached on the first day",
    oneDay: "reached 1 day after install",
    days: "reached {days} days after install",
    reached: "reached",
  },
  fr: {
    heading: "Premiers résultats",
    intro: "Le temps écoulé entre l’installation et chaque premier résultat.",
    kinds: {
      preorder_order: "Première commande en précommande",
      alert_sent: "Première alerte de stock envoyée",
      recovered_sale: "Première vente récupérée grâce à une alerte",
    },
    hints: {
      preorder_order:
        "Pas encore. Publiez une offre de précommande et vérifiez que le bouton s’affiche sur la page produit.",
      alert_sent:
        "Pas encore. Les alertes partent lorsqu’un produit avec des inscriptions en attente revient en stock.",
      recovered_sale:
        "Pas encore. Ce résultat apparaît lorsqu’un acheteur commande un article après avoir reçu son alerte.",
    },
    sameDay: "atteint le premier jour",
    oneDay: "atteint 1 jour après l’installation",
    days: "atteint {days} jours après l’installation",
    reached: "atteint",
  },
  es: {
    heading: "Primeros resultados",
    intro: "El tiempo entre la instalación y cada primer resultado.",
    kinds: {
      preorder_order: "Primer pedido en preventa",
      alert_sent: "Primer aviso de stock enviado",
      recovered_sale: "Primera venta recuperada por un aviso",
    },
    hints: {
      preorder_order:
        "Todavía no. Publica una oferta de preventa y comprueba que el botón aparece en la página del producto.",
      alert_sent:
        "Todavía no. Los avisos salen cuando un producto con inscripciones en espera vuelve a tener stock.",
      recovered_sale:
        "Todavía no. Aparece cuando un comprador pide un artículo después de recibir su aviso.",
    },
    sameDay: "alcanzado el primer día",
    oneDay: "alcanzado 1 día después de la instalación",
    days: "alcanzado {days} días después de la instalación",
    reached: "alcanzado",
  },
};
