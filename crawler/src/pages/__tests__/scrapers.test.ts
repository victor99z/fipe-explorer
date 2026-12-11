import { describe, expect, test } from "bun:test";
import {
  isValidOlxCarUrl,
  mapOlxCarCard,
  OLX_CAR_SELECTORS,
  parseOlxNextData,
} from "../olx-carros";
import {
  isValidWebmotorsCarUrl,
  mapWebmotorsCarCard,
  parseWebmotorsNextData,
  WEBMOTORS_CAR_SELECTORS,
} from "../webmotors-carros";
import { parseCarJsonLdBlocks, splitCssSelectors } from "../extractors";
import { resolveScraperForListing } from "../index";
import { inferLocationFromUrl } from "../../utils/location";
import {
  checkListingUrlAvailability,
  checkListingUrlAvailabilityDetailed,
  classifyListingPageContent,
} from "../../services/listing-availability";

describe("OLX carros scraper", () => {
  test("validates OLX car URLs and rejects recommendation/invalid URLs", () => {
    expect(
      isValidOlxCarUrl(
        "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/honda-civic-2020-1234567890",
        "SC",
      ),
    ).toBe(true);
    expect(
      isValidOlxCarUrl(
        "https://sp.olx.com.br/sao-paulo-e-regiao/autos-e-pecas/carros-vans-e-utilitarios/honda-civic-2020-1234567890",
        "SC",
      ),
    ).toBe(false);
    expect(
      isValidOlxCarUrl(
        "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/honda-civic-2020-1234567890",
      ),
    ).toBe(true);
    expect(
      isValidOlxCarUrl("https://www.olx.com.br/vi/123456?rec=true"),
    ).toBe(false);
    expect(
      isValidOlxCarUrl(
        "https://www.olx.com.br/imoveis/apartamento-joinville-123",
      ),
    ).toBe(false);
    expect(
      isValidOlxCarUrl(
        "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/motos/honda-cg-160-titan-12345",
      ),
    ).toBe(false);
    expect(
      isValidOlxCarUrl(
        "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/pecas-e-acessorios/roda-aro-17-12345",
      ),
    ).toBe(false);
  });

  test("rejects motorcycles and parts even under car URLs", () => {
    expect(
      mapOlxCarCard({
        title: "Honda CG 160 Titan 2023",
        href: "/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/honda-cg-160-123",
        address: "Joinville, Centro",
        price: "R$ 17.500",
        details: "12.000 km",
        seller: "Particular",
        image: "",
      }),
    ).toBeNull();

    expect(
      mapOlxCarCard({
        title: "Yamaha Fazer 250 ABS 2022",
        href: "/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/yamaha-fazer-250-123",
        address: "Joinville, Centro",
        price: "R$ 21.000",
        details: "9.000 km",
        seller: "Loja",
        image: "",
      }),
    ).toBeNull();
  });

  test("maps OLX DOM card", () => {
    const mapped = mapOlxCarCard({
      title: "Honda Civic Touring 1.5 Turbo 2021",
      href: "/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/honda-civic-123456?utm_source=test",
      address: "Joinville, América - SC",
      price: "R$ 139.900",
      details: "42.000 km Automático Gasolina",
      seller: "Profissional",
      date: "2026-11-28T14:00:00Z",
      image: "/_next/image?url=https%3A%2F%2Fstatic.olx.com.br%2Fsxp%2Flisting%2Fstores%2Fverified_official_store_icon.webp&w=32&q=70",
      images: [
        "/_next/image?url=https%3A%2F%2Fstatic.olx.com.br%2Fsxp%2Flisting%2Fstores%2Fverified_official_store_icon.webp&w=32&q=70",
        "https://img.olx.com.br/images/12/123.jpg",
      ],
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.ref).toBe(
      "https://www.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/honda-civic-123456",
    );
    expect(mapped?.features.price).toBe(139900);
    expect(mapped?.features.brand).toBe("Honda");
    expect(mapped?.features.year).toBe(2021);
    expect(mapped?.features.mileage_km).toBe(42000);
    expect(mapped?.features.transmission).toBe("Automático");
    expect(mapped?.features.fuel).toBe("Gasolina");
    expect(mapped?.features.neighborhood).toBe("América");
    expect(mapped?.features.city).toBe("Joinville");
    expect(mapped?.features.seller_type).toBe("Loja");
    expect(mapped?.features.published_at).toBe("2026-11-28T14:00:00.000Z");
    expect(mapped?.images).toEqual(["https://img.olx.com.br/images/12/123.jpg"]);
  });

  test("parses OLX __NEXT_DATA__", () => {
    const items = parseOlxNextData({
      props: {
        pageProps: {
          ads: [
            {
              listId: 998877,
              subject: "Chevrolet Onix Premier 1.0 Turbo 2023",
              price: "R$ 92.500",
              origListTime: 1796000000,
              url: "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/onix-premier-998877",
              location: "Joinville, Saguaçu - SC",
              professionalAd: false,
              properties: [
                { name: "vehicle_brand", value: "GM - Chevrolet" },
                { name: "vehicle_model", value: "Onix" },
                { name: "regdate", value: "2023" },
                { name: "mileage", value: "21000" },
                { name: "gearbox", value: "Automático" },
                { name: "fuel", value: "Flex" },
              ],
              images: [{ original: "https://img.olx.com.br/onix.jpg" }],
            },
          ],
        },
      },
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.features.brand).toBe("Chevrolet");
    expect(items[0]?.features.model).toBe("Onix");
    expect(items[0]?.features.year).toBe(2023);
    expect(items[0]?.features.mileage_km).toBe(21000);
    expect(items[0]?.features.seller_type).toBe("Particular");
    expect(items[0]?.features.published_at).toBe(
      new Date(1796000000 * 1000).toISOString(),
    );
  });
});

describe("Webmotors carros scraper", () => {
  test("validates Webmotors URLs", () => {
    expect(
      isValidWebmotorsCarUrl(
        "https://www.webmotors.com.br/comprar/toyota/corolla/20-vvt-ie-flex-xei-direct-shift/4-portas/2022/55123456",
      ),
    ).toBe(true);
    expect(
      isValidWebmotorsCarUrl("https://www.webmotors.com.br/carros/sc-joinville"),
    ).toBe(false);
  });

  test("maps Webmotors DOM card", () => {
    const mapped = mapWebmotorsCarCard({
      title: "Toyota Corolla XEi 2.0 Flex 2022",
      href: "/comprar/toyota/corolla/xei/4-portas/2022/55123456?pos=1",
      address: "Joinville - SC",
      price: "R$ 129.900",
      details: "2021/2022 35.000 km CVT",
      seller: "Concessionária",
      image: "https://image.webmotors.com.br/_fotos/corolla.jpg",
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.features.brand).toBe("Toyota");
    expect(mapped?.features.price).toBe(129900);
    expect(mapped?.features.year).toBe(2022);
    expect(mapped?.features.mileage_km).toBe(35000);
    expect(mapped?.features.transmission).toBe("CVT");
    expect(mapped?.features.seller_type).toBe("Loja");
  });

  test("parses Webmotors __NEXT_DATA__", () => {
    const items = parseWebmotorsNextData({
      props: {
        pageProps: {
          searchResult: {
            SearchResults: [
              {
                UniqueId: 44332211,
                PublicationDate: "2026-11-30T10:20:00Z",
                Specification: {
                  Make: { Value: "JEEP" },
                  Model: { Value: "COMPASS" },
                  Version: { Value: "1.3 T270 TURBO FLEX LONGITUDE AT6" },
                  YearFabrication: 2022,
                  YearModel: 2023,
                  Odometer: 28400,
                  Transmission: "Automática",
                  Fuel: "Gasolina e álcool",
                  Color: "Branco",
                  BodyType: "SUV",
                },
                Prices: {
                  Price: 138900,
                  FipePrice: 145000,
                },
                Seller: {
                  SellerType: "Loja",
                  City: "Joinville",
                  State: "SC",
                  Neighborhood: "Centro",
                },
                Media: {
                  Photos: [{ PhotoPath: "2023/compass/foto1.jpg" }],
                },
              },
            ],
          },
        },
      },
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.features.brand).toBe("Jeep");
    expect(items[0]?.features.model).toBe("COMPASS");
    expect(items[0]?.features.year).toBe(2023);
    expect(items[0]?.features.mileage_km).toBe(28400);
    expect(items[0]?.features.fipe_price).toBe(145000);
    expect(items[0]?.features.neighborhood).toBe("Centro");
    expect(items[0]?.features.published_at).toBe("2026-11-30T10:20:00.000Z");
    expect(items[0]?.images?.[0]).toContain("image.webmotors.com.br");
  });

  test("parses JSON-LD ItemList of Cars", () => {
    const items = parseCarJsonLdBlocks([
      {
        "@type": "ItemList",
        itemListElement: [
          {
            "@type": "ListItem",
            item: {
              "@type": "Car",
              name: "Hyundai HB20 Comfort 1.0 2021",
              url: "https://www.webmotors.com.br/comprar/hyundai/hb20/2021/123",
              datePosted: "2026-12-01T12:00:00Z",
              brand: { "@type": "Brand", name: "Hyundai" },
              model: "HB20",
              vehicleModelDate: "2021",
              mileageFromOdometer: { value: 45000 },
              offers: { price: 62900 },
            },
          },
        ],
      },
    ]);

    expect(items).toHaveLength(1);
    expect(items[0]?.features.brand).toBe("Hyundai");
    expect(items[0]?.features.price).toBe(62900);
    expect(items[0]?.features.mileage_km).toBe(45000);
    expect(items[0]?.features.published_at).toBe("2026-12-01T12:00:00.000Z");
  });

  test("resolves regional scrapers and infers Curitiba PR fallback location", () => {
    expect(
      resolveScraperForListing(
        "olx-curitiba",
        "https://www.olx.com.br/autos-e-pecas/carros-vans-e-utilitarios/estado-pr/curitiba",
      ),
    ).not.toBeNull();
    expect(
      resolveScraperForListing(
        "webmotors-curitiba",
        "https://www.webmotors.com.br/carros/pr-curitiba",
      ),
    ).not.toBeNull();

    expect(
      inferLocationFromUrl(
        "https://www.olx.com.br/autos-e-pecas/carros-vans-e-utilitarios/estado-pr/curitiba",
      ),
    ).toEqual({ city: "Curitiba", state: "PR" });
    expect(
      inferLocationFromUrl("https://www.webmotors.com.br/carros/sc-jaragua-do-sul"),
    ).toEqual({ city: "Jaraguá do Sul", state: "SC" });

    const olxCuritibaNoAddr = mapOlxCarCard(
      {
        title: "Honda Fit EX 1.5 Flex 2020",
        href: "/autos-e-pecas/carros-vans-e-utilitarios/honda-fit-999",
        address: "",
        price: "R$ 84.900",
        details: "45.000 km CVT Flex",
        seller: "Loja",
        image: "",
      },
      "https://www.olx.com.br/autos-e-pecas/carros-vans-e-utilitarios/estado-pr/curitiba",
    );
    expect(olxCuritibaNoAddr?.features.city).toBe("Curitiba");
    expect(olxCuritibaNoAddr?.features.state).toBe("PR");
  });

  test("checks listing URL availability conservatively against 404, redirects, sold markers and 403 challenges", async () => {
    const gone = await checkListingUrlAvailability(
      "https://pr.olx.com.br/d/carros/onix-123",
      async () => ({ status: 404, url: "https://pr.olx.com.br/d/carros/onix-123", text: async () => "" }),
    );
    expect(gone).toBe("inactive");

    const redirected = await checkListingUrlAvailability(
      "https://www.webmotors.com.br/comprar/vw/polo/123",
      async () => ({
        status: 200,
        url: "https://www.webmotors.com.br/carros/pr-curitiba",
        text: async () => "<html>".repeat(60),
      }),
    );
    expect(redirected).toBe("inactive");

    const olxCategoryRedirect = await checkListingUrlAvailability(
      "https://pr.olx.com.br/curitiba/autos-e-pecas/carros-vans-e-utilitarios/onix-1234567",
      async () => ({
        status: 200,
        url: "https://www.olx.com.br/autos-e-pecas/carros-vans-e-utilitarios/estado-pr/curitiba",
        text: async () => "<html>".repeat(60),
      }),
    );
    expect(olxCategoryRedirect).toBe("inactive");

    const soldPhrase = await checkListingUrlAvailability(
      "https://pr.olx.com.br/d/carros/polo-999",
      async () => ({
        status: 200,
        url: "https://pr.olx.com.br/d/carros/polo-999",
        text: async () => `<html><body>${" ".repeat(220)}Este anúncio foi removido pelo anunciante</body></html>`,
      }),
    );
    expect(soldPhrase).toBe("inactive");

    const challenge = await checkListingUrlAvailability(
      "https://pr.olx.com.br/d/carros/hb20-123",
      async () => ({ status: 403, url: "https://pr.olx.com.br/d/carros/hb20-123", text: async () => "Cloudflare" }),
    );
    expect(challenge).toBe("unknown");

    const active = await checkListingUrlAvailability(
      "https://www.webmotors.com.br/comprar/fiat/argo/2023/999",
      async () => ({
        status: 200,
        url: "https://www.webmotors.com.br/comprar/fiat/argo/2023/999",
        text: async () => `<html><body>${"Fiat Argo 1.0 Drive ".repeat(30)}</body></html>`,
      }),
    );
    expect(active).toBe("active");

    const olxNotExist = await checkListingUrlAvailabilityDetailed(
      "https://sc.olx.com.br/d/carros/onix-9999",
      async () => ({
        status: 200,
        url: "https://sc.olx.com.br/d/carros/onix-9999",
        text: async () => `<html><body>${" ".repeat(220)}Que pena! Esse anúncio não existe mais</body></html>`,
      }),
    );
    expect(olxNotExist).toEqual({
      status: "inactive",
      reason: "unavailable_marker",
    });

    const webmotorsNotFoundSlug = await checkListingUrlAvailabilityDetailed(
      "https://www.webmotors.com.br/comprar/vw/polo/2022/123",
      async () => ({
        status: 200,
        url: "https://www.webmotors.com.br/veiculo-nao-encontrado",
        text: async () => `<html><body>${" ".repeat(220)}</body></html>`,
      }),
    );
    expect(webmotorsNotFoundSlug).toEqual({
      status: "inactive",
      reason: "redirected_away",
    });

    const olxScreenshotUrl =
      "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/hyundai-hb20-vision-1-0-tb-flex-12v-aut-2022-1555919180";
    const olxScreenshotHtml = `
      <html>
        <head><title>OLX - A página não foi encontrada</title></head>
        <body>
          <h1>A página não foi encontrada...</h1>
          <p>Não conseguimos localizar a página que você desejava. Tente fazer uma nova busca ou explore mais abaixo.</p>
          <h2>Similares a este anúncio</h2>
        </body>
      </html>
    `;

    const olxScreenshotHttp = await checkListingUrlAvailabilityDetailed(
      olxScreenshotUrl,
      async () => ({
        status: 200,
        url: olxScreenshotUrl,
        text: async () => olxScreenshotHtml,
      }),
    );
    expect(olxScreenshotHttp).toEqual({
      status: "inactive",
      reason: "unavailable_marker",
    });

    const olxScreenshotPup = classifyListingPageContent({
      url: olxScreenshotUrl,
      finalUrl: olxScreenshotUrl,
      httpStatus: 200,
      title: "OLX",
      headings: "A página não foi encontrada... | Similares a este anúncio",
      bodyText:
        "A página não foi encontrada... Não conseguimos localizar a página que você desejava. Tente fazer uma nova busca ou explore mais abaixo.",
      html: olxScreenshotHtml,
      checkedVia: "puppeteer",
    });
    expect(olxScreenshotPup.status).toBe("inactive");
    expect(olxScreenshotPup.reason).toBe("puppeteer_unavailable_marker");

    const next404 = classifyListingPageContent({
      url: olxScreenshotUrl,
      finalUrl: olxScreenshotUrl,
      httpStatus: 200,
      title: "OLX",
      bodyText: "Conteudo renderizado suficiente ".repeat(8),
      nextData: { page: "/404", props: { pageProps: { statusCode: 404 } } },
      checkedVia: "puppeteer",
    });
    expect(next404.status).toBe("inactive");
    expect(next404.reason).toBe("puppeteer_next_404");

    const turnstileChallenge = classifyListingPageContent({
      url: olxScreenshotUrl,
      finalUrl: olxScreenshotUrl,
      httpStatus: 200,
      title: "Just a moment...",
      bodyText: "Verifying you are human. This may take a few seconds.",
      checkedVia: "puppeteer",
    });
    expect(turnstileChallenge.status).toBe("unknown");

    const benignAzionLive = classifyListingPageContent({
      url: olxScreenshotUrl,
      finalUrl: olxScreenshotUrl,
      httpStatus: 200,
      title: "Hyundai HB20 Vision 1.0 TB Flex 12V Aut 2022",
      bodyText:
        "Hyundai HB20 Vision 1.0 Turbo Automático 2022 em ótimo estado, Joinville SC. ".repeat(
          4,
        ),
      html: `<html><head><script src="https://cdn.azion.net/sdk.js"></script></head><body>${"Hyundai HB20 ".repeat(30)}</body></html>`,
      checkedVia: "puppeteer",
    });
    expect(benignAzionLive.status).toBe("active");
    expect(benignAzionLive.reason).toBe("puppeteer_live");
    expect(benignAzionLive.snapshot).toBeUndefined();
  });

  test("splits compound CSS price selectors in priority order without breaking :not() clauses", () => {
    const olxParts = splitCssSelectors(OLX_CAR_SELECTORS.price!);
    expect(olxParts[0]).toBe("h3.olx-adcard__price");
    expect(olxParts).toContain(
      "[class*='price']:not([class*='old-price']):not([class*='old_price'])",
    );

    const wmParts = splitCssSelectors(WEBMOTORS_CAR_SELECTORS.price!);
    expect(wmParts[0]).toBe(
      "[data-testid*='price']:not([class*='old']):not([class*='Old'])",
    );
    expect(wmParts.some((p) => p.includes(":has-text"))).toBe(false);
  });

  test("extracts live price, mileage and publishedAt from OLX __ADVIEW_STATE__, Webmotors __NEXT_DATA__, JSON-LD and DOM box safely", () => {
    const poloUrl =
      "https://sc.olx.com.br/norte-de-santa-catarina/autos-e-pecas/carros-vans-e-utilitarios/vw-polo-comfortline-2024-1555919180";

    // 1. OLX __ADVIEW_STATE__ (ignores oldPrice R$ 81.870)
    const adViewLive = classifyListingPageContent({
      url: poloUrl,
      finalUrl: poloUrl,
      httpStatus: 200,
      title: "Volkswagen Polo Comfortline 2024",
      bodyText: "Volkswagen Polo Comfortline TSI 1.0 Flex Automático Joinville SC ".repeat(4),
      adViewState: {
        queries: [
          {
            queryKey: ["ad", 1555919180],
            state: {
              data: {
                listId: 1555919180,
                priceValue: "R$ 81.500",
                price: "R$ 81.500",
                oldPrice: "R$ 81.870",
                origListTime: "2026-11-24T13:15:00.000Z",
                properties: [
                  { name: "regdate", value: "2024" },
                  { name: "mileage", value: "55526" },
                ],
              },
            },
          },
        ],
      },
      checkedVia: "puppeteer",
    });
    expect(adViewLive.status).toBe("active");
    expect(adViewLive.snapshot).toEqual({
      price: 81500,
      mileageKm: 55526,
      publishedAt: "2026-11-24T13:15:00.000Z",
      priceSource: "adview_state",
    });

    // 2. HTML script extraction + JSON-LD Person.makesOffer while ignoring ItemList widgets
    const jsonLdLive = classifyListingPageContent({
      url: poloUrl,
      finalUrl: poloUrl,
      httpStatus: 200,
      title: "Volkswagen Polo Comfortline 2024",
      bodyText: "Volkswagen Polo Comfortline TSI Joinville ".repeat(4),
      html: `
        <html><body>
          <script type="application/ld+json">${JSON.stringify({
            "@type": "ItemList",
            itemListElement: [
              {
                "@type": "ListItem",
                item: { "@type": "Car", name: "Promo", offers: { price: 35838 } },
              },
            ],
          })}</script>
          <script type="application/ld+json">${JSON.stringify({
            "@context": "https://schema.org",
            "@type": "Person",
            name: "Luciano Da Silva",
            makesOffer: {
              "@type": "Offer",
              priceSpecification: { "@type": "UnitPriceSpecification", price: "81500" },
              itemOffered: {
                "@type": "Car",
                mileageFromOdometer: { value: "55.526 km" },
                datePosted: "2026-11-24T12:00:00Z",
              },
            },
          })}</script>
        </body></html>
      `,
      checkedVia: "http",
    });
    expect(jsonLdLive.status).toBe("active");
    expect(jsonLdLive.snapshot).toEqual({
      price: 81500,
      mileageKm: 55526,
      publishedAt: "2026-11-24T12:00:00.000Z",
      priceSource: "json_ld",
    });

    // 3. Webmotors __NEXT_DATA__
    const wmUrl =
      "https://www.webmotors.com.br/comprar/vw/polo/comfortline/4-portas/2024/55990011";
    const wmLive = classifyListingPageContent({
      url: wmUrl,
      finalUrl: wmUrl,
      httpStatus: 200,
      title: "Volkswagen Polo 2024",
      bodyText: "Volkswagen Polo Comfortline Automático 2024 Joinville ".repeat(4),
      nextData: {
        props: {
          pageProps: {
            info: {
              PublicationDate: "2026-11-20T09:30:00Z",
              Prices: { Price: 81500 },
              Specification: { Odometer: 55526 },
            },
          },
        },
      },
      checkedVia: "puppeteer",
    });
    expect(wmLive.status).toBe("active");
    expect(wmLive.snapshot).toEqual({
      price: 81500,
      mileageKm: 55526,
      publishedAt: "2026-11-20T09:30:00.000Z",
      priceSource: "next_data",
    });

    // 4. Scoped DOM fallback accepts valid price box and rejects installments or junk
    const domValid = classifyListingPageContent({
      url: poloUrl,
      finalUrl: poloUrl,
      httpStatus: 200,
      bodyText: "Volkswagen Polo Comfortline Joinville ".repeat(4),
      domPriceText: "R$ 81.500",
      checkedVia: "puppeteer",
    });
    expect(domValid.snapshot).toEqual({ price: 81500, priceSource: "dom_price_box" });

    const domInstallment = classifyListingPageContent({
      url: poloUrl,
      finalUrl: poloUrl,
      httpStatus: 200,
      bodyText: "Volkswagen Polo Comfortline Joinville ".repeat(4),
      domPriceText: "48x R$ 2.157,74",
      checkedVia: "puppeteer",
    });
    expect(domInstallment.snapshot).toBeUndefined();

    const domTooCheap = classifyListingPageContent({
      url: poloUrl,
      finalUrl: poloUrl,
      httpStatus: 200,
      bodyText: "Volkswagen Polo Comfortline Joinville ".repeat(4),
      domPriceText: "R$ 1.800",
      checkedVia: "puppeteer",
    });
    expect(domTooCheap.snapshot).toBeUndefined();

    // 5. Inactive __ADVIEW_STATE__ produces inactive without snapshot
    const adViewInactive = classifyListingPageContent({
      url: poloUrl,
      finalUrl: poloUrl,
      httpStatus: 200,
      bodyText: "Volkswagen Polo Comfortline ".repeat(4),
      adViewState: {
        queries: [
          {
            queryKey: ["ad", 1555919180],
            state: { data: { status: "inactive", priceValue: "R$ 81.500" } },
          },
        ],
      },
      checkedVia: "puppeteer",
    });
    expect(adViewInactive.status).toBe("inactive");
    expect(adViewInactive.reason).toBe("puppeteer_adview_inactive");
    expect(adViewInactive.snapshot).toBeUndefined();
  });
});
