import flatMap from "array.prototype.flatmap";
import BigNumber from "bignumber.js";
import pluralize from "pluralize";
import {
    ApplicationCommandPermissionType,
    CommandContext,
    CommandOptionType,
    SlashCreator,
} from "slash-create";
import { ComponentConfirmation } from "../../../services/Discord";
import { LookupPlayer } from "../../../services/PlayFab";
import config, { Role } from "../../../structures/Config";
import SlashCommand from "../../../structures/SlashCommand";
import Watchdog from "../../../structures/Watchdog";
import logger from "../../../utils/logger";
import {
    describeGlobalPunishmentSummary,
    summarizeGlobalPunishments,
} from "../../../utils/globalPunishments";
import { outputPlayerIDs } from "../../../utils/PlayerID";

export default class GlobalBan extends SlashCommand {
    constructor(creator: SlashCreator, bot: Watchdog, commandName: string) {
        super(creator, bot, {
            name: commandName,
            description: "Globally ban a player",
            options: [
                {
                    name: "player",
                    description: "PlayFab ID of the player",
                    required: true,
                    type: CommandOptionType.STRING,
                },
                {
                    name: "duration",
                    description: "Duration of the ban in minutes",
                    required: true,
                    type: CommandOptionType.INTEGER,
                },
                {
                    name: "reason",
                    description: "Reason of the ban",
                    type: CommandOptionType.STRING,
                },
            ],
            dmPermission: false,
            requiredPermissions: [],
            // permissions: Object.assign(
            //     {},
            //     ...bot.client.guilds.map((guild) => ({
            //         [guild.id]: flatMap(
            //             (config.get("discord.roles") as Role[]).filter((role) =>
            //                 role.commands.includes(commandName)
            //             ),
            //             (role) =>
            //                 role.Ids.map((id) => ({
            //                     type: ApplicationCommandPermissionType.ROLE,
            //                     id,
            //                     permission: true,
            //                 }))
            //         ),
            //     }))
            // ),
        });
    }

    hasPermission(ctx: CommandContext): string | boolean {
        // const permissions = Object.assign(
        //     {},
        //     ...this.bot.client.guilds.map((guild) => ({
        //         [guild.id]: flatMap(
        //             (config.get("discord.roles") as Role[]).filter((role) =>
        //                 role.commands.includes(this.commandName)
        //             ),
        //             (role) =>
        //                 role.Ids.map((id) => ({
        //                     type: ApplicationCommandPermissionType.ROLE,
        //                     id,
        //                     permission: true,
        //                 }))
        //         ),
        //     }))
        // );

        // return (
        //     permissions[ctx.guildID]?.some((permission) =>
        //         ctx.member.roles.includes(permission.id)
        //     ) ?? false
        // );

        return ctx.member.roles.some((r) =>
            (config.get("discord.roles") as Role[])
                .filter((role) => role.commands.includes(this.commandName))
                .find((role) => role.Ids.includes(r))
        );
    }

    async run(ctx: CommandContext) {
        await ctx.defer();
        const options = {
            player: ctx.options.player as string,
            duration: new BigNumber(ctx.options.duration as number),
            reason: ctx.options.reason as string | null,
        };

        const query = options.player;
        const ingamePlayers = flatMap(
            await this.bot.rcon.getIngamePlayers(),
            (server) => server.players
        );
        const exactMatches = new Map<string, string>();
        for (const ingamePlayer of ingamePlayers) {
            if (
                ingamePlayer.id === query ||
                ingamePlayer.name?.toLowerCase() === query.toLowerCase()
            ) {
                exactMatches.set(ingamePlayer.id, ingamePlayer.name);
            }
        }

        if (exactMatches.size > 1) {
            return await ctx.send(
                `Multiple players match "${query}" (${[
                    ...exactMatches.keys(),
                ].join(", ")}), use the PlayFab ID instead`
            );
        }

        const [matchedId, matchedName] = [...exactMatches.entries()][0] || [];
        const ingamePlayer = matchedId
            ? { id: matchedId, name: matchedName }
            : await this.bot.rcon.getIngamePlayer(query);
        const player =
            this.bot.cachedPlayers.get(ingamePlayer?.id || options.player) ||
            (await LookupPlayer(ingamePlayer?.id || options.player));
        const duration = options.duration;
        const reason = options.reason;

        if (!player?.id) {
            return await ctx.send("Invalid player provided");
        }

        try {
            ComponentConfirmation(
                ctx,
                {
                    embeds: [
                        {
                            description: [
                                `Are you sure you want to globally ban ${
                                    player.name
                                } (${outputPlayerIDs(player.ids, true)})?\n`,
                                `Duration: ${
                                    duration.isEqualTo(0)
                                        ? "PERMANENT"
                                        : pluralize(
                                              "minute",
                                              duration.toNumber(),
                                              true
                                          )
                                }`,
                                `Reason: ${reason || "None given"}`,
                            ].join("\n"),
                            color: 15158332,
                        },
                    ],
                },
                async (btnCtx) => {
                    if (ctx.user.id !== btnCtx.user.id) return;

                    const result = await this.bot.rcon.globalBan(
                        {
                            ids: { playFabID: ctx.member.id },
                            id: ctx.member.id,
                            name: `${ctx.member.displayName}#${ctx.member.user.discriminator}`,
                        },
                        player,
                        duration,
                        reason
                    );
                    const summary = summarizeGlobalPunishments(
                        result.map((server) => ({
                            name: server.name,
                            status: server.data.status,
                            result: server.data.result,
                        }))
                    );
                    const applied = summary.applied > 0;

                    const fields = [
                        ["Applied servers", "applied"],
                        ["Failed servers", "failed"],
                        [
                            "Skipped servers (ignore global punishments)",
                            "skipped",
                        ],
                        ["Unavailable servers", "unavailable"],
                        ["Already permanently banned", "already-banned"],
                    ]
                        .map(([name, status]) => ({
                            name,
                            results: result.filter(
                                (server) => server.data.status === status
                            ),
                        }))
                        .filter((field) => field.results.length)
                        .map((field) => ({
                            name: field.name,
                            value: field.results
                                .map(
                                    (server) =>
                                        `${server.name} (${server.data.result})`
                                )
                                .join("\n"),
                        }));

                    logger.info(
                        "Command",
                        `${ctx.member.displayName}#${
                            ctx.member.user.discriminator
                        } ${applied ? "globally banned" : "failed to globally ban"} ${
                            player.name
                        } (${player.id}) (Duration: ${
                            duration.isEqualTo(0)
                                ? "PERMANENT"
                                : pluralize("minute", duration.toNumber(), true)
                        }, Reason: ${reason || "None given"}) [${
                            describeGlobalPunishmentSummary(summary)
                        }]`
                    );

                    await btnCtx.editParent({
                        embeds: [
                            {
                                description: [
                                    `${
                                        applied
                                            ? "Globally banned"
                                            : "Failed to globally ban"
                                    } ${player.name} (${outputPlayerIDs(
                                        player.ids,
                                        true
                                    )})\n`,
                                    `Duration: ${
                                        duration.isEqualTo(0)
                                            ? "PERMANENT"
                                            : pluralize(
                                                  "minute",
                                                  duration.toNumber(),
                                                  true
                                              )
                                    }`,
                                    `Reason: ${reason || "None given"}\n`,
                                    describeGlobalPunishmentSummary(summary),
                                ].join("\n"),
                                ...(fields.length && { fields }),
                            },
                        ],
                        components: [],
                    });
                }
            );
        } catch (error) {
            await ctx.send({
                content: `An error occured while performing the command (${
                    error.message || error
                })`,
            });
        }
    }
}
