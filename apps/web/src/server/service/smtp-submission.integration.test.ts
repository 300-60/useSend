import { afterAll, expect, it, describe } from "vitest";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { persistSubmission, reconcileSmtp } from "./smtp-submission";

const teams: number[] = [];
describe.skipIf(process.env.RUN_INTEGRATION !== "true")(
  "PostgreSQL SMTP receipts",
  () => {
    afterAll(async () => {
      await db.team.deleteMany({ where: { id: { in: teams } } });
      await db.$disconnect();
    });
    async function fixture() {
      const team = await db.team.create({ data: { name: "SMTP fixture" } });
      teams.push(team.id);
      const domain = await db.domain.create({
        data: {
          teamId: team.id,
          name: randomUUID() + ".test",
          publicKey: "fixture",
          region: "test",
        },
      });
      const create = (tx: Prisma.TransactionClient) =>
        tx.email.create({
          data: {
            domainId: domain.id,
            teamId: team.id,
            subject: "fixture",
            from: "a@from.test",
            to: ["b@to.test"],
            text: "body",
            headers: "signed",
          },
        });
      const save = (key?: string, bodyHash = "test") =>
        persistSubmission(team.id, "test", { key, bodyHash }, create);
      return { team, create, save };
    }
    it("serializes concurrent retries per team and persists only one email", async () => {
      const a = await fixture(),
        b = await fixture();
      const key = randomUUID();
      const results = await Promise.all(
        Array.from({ length: 8 }, () => a.save(key)),
      );
      expect(results.filter((x) => x.created)).toHaveLength(1);
      const { email } = results[0]!;
      expect(new Set(results.map((r) => r.email.id)).size).toBe(1);
      expect(await db.email.count({ where: { teamId: a.team.id } })).toBe(1);
      expect((await b.save(key)).email.id).not.toBe(email.id);
      await expect(a.save(key, "different")).rejects.toMatchObject({
        status: 409,
      });
      const recovered: string[] = [];
      const queue = {
        exists: async () => false,
        add: async (id: string, team: number) => {
          if (team === a.team.id) recovered.push(id);
        },
      };
      await reconcileSmtp(queue);
      expect(recovered).toEqual([email.id]);
      await db.email.update({
        where: { id: email.id },
        data: { latestStatus: "DELIVERY_DELAYED" },
      });
      await reconcileSmtp(queue);
      await db.email.update({
        where: { id: email.id },
        data: {
          latestStatus: "QUEUED",
          sesEmailId: randomUUID(),
          headers: null,
          text: null,
        },
      });
      await reconcileSmtp(queue);
      expect(recovered).toHaveLength(1);
      expect((await a.save(key)).email.id).toBe(email.id);
      expect((await a.save(key)).email.text).toBeNull();
    }, 20000);
    it("rolls back both writes on failure and keeps unkeyed messages distinct", async () => {
      const { team, create, save } = await fixture();
      await expect(
        persistSubmission(
          team.id,
          "test",
          { key: randomUUID(), bodyHash: "test" },
          async (tx) => {
            await create(tx);
            throw new Error("interrupted");
          },
        ),
      ).rejects.toThrow("interrupted");
      expect(await db.email.count({ where: { teamId: team.id } })).toBe(0);
      expect((await save()).email.id).not.toBe((await save()).email.id);
    });
  },
);
