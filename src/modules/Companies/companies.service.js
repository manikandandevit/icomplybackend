import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { config } from "../../config/index.js";
import { AppError } from "../../core/errors/AppError.js";
import { countryRepository } from "../Country/country.repository.js";
import { pricingRepository } from "../Pricing/pricing.repository.js";
import { onboardRepository } from "../Onboard/onboard.repository.js";
import { companiesRepository } from "./companies.repository.js";
import { companiesStorage } from "./companies.storage.js";
import { MAX_TRIAL_EXTENSION_DAYS } from "./companies.constants.js";

const withBilling = async (payload) => {
  const country = await countryRepository.findById(payload.billingCountryId);

  if (!country) {
    throw new AppError("Select a valid country", 422, "COUNTRY_REQUIRED");
  }

  const pricing = await pricingRepository.findByCountryId(payload.billingCountryId);

  if (!pricing) {
    throw new AppError("Add pricing for this country first", 422, "PRICING_REQUIRED");
  }

  return {
    ...payload,
    billingCountryId: String(payload.billingCountryId),
    billingCurrencyCode: pricing.currencyCode,
    billingCurrencySymbol: pricing.currencySymbol,
    billingPerUserPrice: pricing.perUserPrice,
    billingCountryPrices: Object.fromEntries(
      Object.entries(pricing.countryPrices ?? {}).map(([id, price]) => [String(id), Number(price)])
    ),
  };
};

const withOperationCountries = async (payload) => {
  const listed = await countryRepository.list();
  const allowed = new Set(listed.map((country) => String(country.id)));
  const countries = payload.countries.filter((id) => allowed.has(String(id)));

  if (countries.length === 0 || countries.length !== payload.countries.length) {
    throw new AppError("Select a valid country of operation", 422, "COUNTRIES_INVALID");
  }

  return { ...payload, countries };
};

const sheetRateOf = (prices, countryId) => {
  const id = String(countryId);

  for (const [key, value] of Object.entries(prices ?? {})) {
    if (String(key) === id) {
      const rate = Number(value);
      if (Number.isFinite(rate) && rate > 0) {
        return rate;
      }
    }
  }

  return 0;
};

const usersOf = (countryUsers, countryId) => {
  const id = String(countryId);

  if (!countryUsers || typeof countryUsers !== "object") {
    return undefined;
  }

  if (countryUsers[countryId] != null) {
    return countryUsers[countryId];
  }

  if (countryUsers[id] != null) {
    return countryUsers[id];
  }

  for (const [key, value] of Object.entries(countryUsers)) {
    if (String(key) === id) {
      return value;
    }
  }

  return undefined;
};

const withSubscription = async (payload) => {
  if (payload.plan !== "Standard") {
    return {
      ...payload,
      users: 0,
      monthlyValue: null,
      onboardAmount: null,
      countryUsers: {},
    };
  }

  const prices = payload.billingCountryPrices ?? {};
  const onboard = await onboardRepository.findByCountryId(payload.billingCountryId);

  if (!onboard || !(Number(onboard.amount) > 0)) {
    throw new AppError("Add onboard amount for this country first", 422, "ONBOARD_REQUIRED");
  }
  const saved = {};
  let users = 0;
  let monthly = 0;

  for (const countryId of payload.countries) {
    const count = Number.parseInt(String(usersOf(payload.countryUsers, countryId) ?? ""), 10);
    const rate = sheetRateOf(prices, countryId);

    if (!Number.isInteger(count) || count < 1) {
      throw new AppError("Enter licensed users for each country of operation", 422, "USERS_REQUIRED");
    }

    if (!Number.isFinite(rate) || rate <= 0) {
      throw new AppError("Add pricing for each country of operation in the billing country", 422, "PRICING_REQUIRED");
    }

    users += count;
    monthly += rate * count;
    saved[String(countryId)] = count;
  }

  return {
    ...payload,
    users,
    monthlyValue: Number(monthly.toFixed(2)),
    onboardAmount: Number(Number(onboard.amount).toFixed(2)),
    trialDaysLeft: null,
    countryUsers: saved,
  };
};

export const companiesService = {
  list: () => companiesRepository.list(),

  uploadLogo: (file) => companiesStorage.upload(file),

  async logoById(id) {
    const key = await companiesRepository.findLogoKey(id);

    if (!key) {
      throw new AppError("Company logo not found", 404, "LOGO_NOT_FOUND");
    }

    return companiesStorage.get(key);
  },

  async get(id) {
    const company = await companiesRepository.findById(id);

    if (!company) {
      throw new AppError("Company not found", 404, "COMPANY_NOT_FOUND");
    }

    return company;
  },

  async create(payload) {
    if (payload.pan) {
      const existing = await companiesRepository.findByPan(payload.pan);
      if (existing) {
        throw new AppError("A company with this PAN already exists", 409, "COMPANY_EXISTS");
      }
    }

    const billed = await withSubscription(await withBilling(await withOperationCountries(payload)));
    const passwordHash = await bcrypt.hash(payload.password, 10);
    const status = billed.plan === "Free Trial" ? "Active" : "Inactive";
    return companiesRepository.create({ ...billed, passwordHash, status });
  },

  async update(id, payload) {
    const company = await companiesRepository.findById(id);

    if (!company) {
      throw new AppError("Company not found", 404, "COMPANY_NOT_FOUND");
    }

    if (payload.pan) {
      const existing = await companiesRepository.findByPan(payload.pan, id);
      if (existing) {
        throw new AppError("A company with this PAN already exists", 409, "COMPANY_EXISTS");
      }
    }

    const billed = await withSubscription(await withBilling(await withOperationCountries(payload)));
    const passwordHash = payload.password ? await bcrypt.hash(payload.password, 10) : null;
    return companiesRepository.update(id, { ...billed, passwordHash });
  },

  async updateStatus(id, status) {
    const company = await companiesRepository.findById(id);

    if (!company) {
      throw new AppError("Company not found", 404, "COMPANY_NOT_FOUND");
    }

    const next = status === "Active" ? "Active" : "Inactive";
    const updated = await companiesRepository.updateStatus(id, next);

    if (!updated) {
      throw new AppError("Company not found", 404, "COMPANY_NOT_FOUND");
    }

    return updated;
  },

  /** Super Admin: extend a free trial by N days from today. */
  async extendTrial(id, days) {
    const company = await companiesRepository.findById(id);
    if (!company) {
      throw new AppError("Company not found", 404, "COMPANY_NOT_FOUND");
    }
    if (company.plan === "Standard") {
      throw new AppError("Only a free trial can be extended", 422, "NOT_FREE_TRIAL");
    }
    const count = Number(days);
    if (!Number.isInteger(count) || count < 1 || count > MAX_TRIAL_EXTENSION_DAYS) {
      throw new AppError(`Enter days between 1 and ${MAX_TRIAL_EXTENSION_DAYS}`, 422, "INVALID_DAYS");
    }
    const updated = await companiesRepository.extendTrial(id, count);
    if (!updated) {
      throw new AppError("Company not found", 404, "COMPANY_NOT_FOUND");
    }
    return updated;
  },

  async loginAsCompany(id) {
    const company = await companiesRepository.findById(id);

    if (!company) {
      throw new AppError("Company not found", 404, "COMPANY_NOT_FOUND");
    }

    if (company.status !== "Active") {
      throw new AppError("Company is inactive. Please activate it first to login.", 400, "COMPANY_INACTIVE");
    }

    const publicUser = {
      id: String(company.id),
      name: company.tradeName || company.legalName || company.name,
      email: company.email,
      role: "CompanyAdmin",
      department: "Company",
      companyId: String(company.id),
      isOwner: true,
      companyAccess: "All Companies",
      designationId: null,
      imageUrl: company.logoUrl,
    };

    const token = jwt.sign(
      {
        sub: `company:${company.id}`,
        email: company.email,
        role: "CompanyAdmin",
        type: "company",
        companyId: String(company.id),
      },
      config.jwt.secret,
      { expiresIn: config.jwt.expiresIn },
    );

    return {
      token,
      expiresIn: config.jwt.expiresIn,
      user: publicUser,
      company,
    };
  },

  async addUsers(id, countryUsersInput) {
    const company = await companiesRepository.findById(id);

    if (!company) {
      throw new AppError("Company not found", 404, "COMPANY_NOT_FOUND");
    }

    if (company.plan !== "Standard") {
      throw new AppError("Add users is available for Standard plans only", 422, "PLAN_REQUIRED");
    }

    if (!company.billingCountryId) {
      throw new AppError("Billing country is required", 422, "COUNTRY_REQUIRED");
    }

    const countries = Array.isArray(company.countries) ? company.countries.map(String) : [];

    if (countries.length === 0) {
      throw new AppError("Select at least one country of operation", 422, "COUNTRIES_INVALID");
    }

    const source =
      countryUsersInput && typeof countryUsersInput === "object" && !Array.isArray(countryUsersInput)
        ? countryUsersInput
        : {};

    const nextCountryUsers = {};

    for (const countryId of countries) {
      const idKey = String(countryId);
      const count = Number.parseInt(String(usersOf(source, idKey) ?? ""), 10);

      if (!Number.isInteger(count) || count < 1) {
        throw new AppError("Enter licensed users for each country of operation", 422, "USERS_REQUIRED");
      }

      nextCountryUsers[idKey] = count;
    }

    const billed = await withSubscription(
      await withBilling(
        await withOperationCountries({
          plan: "Standard",
          billingCountryId: company.billingCountryId,
          countries,
          countryUsers: nextCountryUsers,
        })
      )
    );

    const updated = await companiesRepository.updateUsers(id, {
      users: billed.users,
      monthlyValue: billed.monthlyValue,
      countryUsers: billed.countryUsers,
      onboardAmount: billed.onboardAmount,
      billingCurrencyCode: billed.billingCurrencyCode,
      billingCurrencySymbol: billed.billingCurrencySymbol,
    });

    if (!updated) {
      throw new AppError("Company not found", 404, "COMPANY_NOT_FOUND");
    }

    return updated;
  },
};
