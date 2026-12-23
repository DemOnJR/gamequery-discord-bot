'use strict';

const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const shared = require('./shared');
const hosted = require('../lib/hosted');
const embeds = require('../lib/embeds');
const config = require('../config');

const linkData = new SlashCommandBuilder()
  .setName('link')
  .setDescription('Connect your gamequery.dev account so this Discord can use your Pro plan');

const proData = new SlashCommandBuilder()
  .setName('pro')
  .setDescription('Check or apply your Pro plan in this Discord')
  .addSubcommand((sub) => sub
    .setName('status')
    .setDescription('Show which plan this Discord is on'))
  .addSubcommand((sub) => sub
    .setName('claim')
    .setDescription('Apply your Pro subscription to this Discord'))
  .addSubcommand((sub) => sub
    .setName('release')
    .setDescription('Take your Pro subscription off this Discord so you can use it elsewhere'));

function selfHostedNotice() {
  return new EmbedBuilder()
    .setColor(embeds.COLORS.online)
    .setTitle('This bot is self-hosted')
    .setDescription(
      'Every feature is already unlocked. Linking an account is only needed on the bot hosted at '
      + `${config.siteUrl}, where it applies an API PRO subscription to a Discord server.`
    )
    .addFields({
      name: 'What this copy still needs',
      value: 'A gamequery.dev API key, which is what supplies the server data. '
        + `Manage it at ${config.siteUrl}/dashboard/keys.`,
    });
}

async function executeLink(interaction) {
  await interaction.deferReply({ flags: shared.EPHEMERAL });

  if (hosted) {
    await hosted.account.link(interaction);
    return;
  }

  await interaction.editReply({ embeds: [selfHostedNotice()] });
}

async function executePro(interaction) {
  if (!(await shared.requireGuild(interaction))) {
    return;
  }

  const sub = interaction.options.getSubcommand();

  if (sub !== 'status' && !(await shared.requireManager(interaction))) {
    return;
  }

  await interaction.deferReply({ flags: shared.EPHEMERAL });

  if (hosted) {
    await hosted.account.pro[sub](interaction);
    return;
  }

  await interaction.editReply({ embeds: [selfHostedNotice()] });
}

module.exports = {
  link: { data: linkData, execute: executeLink },
  pro: { data: proData, execute: executePro },
};
